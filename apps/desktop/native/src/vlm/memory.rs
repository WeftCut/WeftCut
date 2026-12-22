//! What one `llama-mtmd-cli` run takes from system RAM, for its admission
//! (`inference::sidecar`), and the GGUF header read behind the KV cache size.
//! Whether the machine has GPU memory apart from RAM is `inference::gpu`'s.

use std::collections::HashMap;
use std::io::{BufReader, Read, Seek};
use std::path::Path;

use crate::inference::gpu::DedicatedGpu;

const MIB: u64 = 1 << 20;

/// What a run holds beyond weights and KV cache: compute buffers, the
/// projector's working buffers, decoded frames, the runtime. llama.cpp b10103
/// with an 8B model held 900 MiB of private memory with everything offloaded,
/// and 730 MiB past weights and KV cache on CPU.
const WORKSPACE_MIB: u64 = 1024;

/// One run's memory: the weights (model and projector files) and the KV cache.
pub(super) struct RunMemory {
    weights_mib: u64,
    kv_mib: u64,
}

impl RunMemory {
    pub(super) fn of(model: &Path, mmproj: &Path, n_ctx: u64) -> Self {
        let size = |path: &Path| std::fs::metadata(path).map_or(0, |file| file.len());
        let weights = size(model) + size(mmproj);
        // A header that cannot be read charges the weights a second time,
        // which covers the KV cache of any model at this context size.
        let kv = kv_cache_bytes(model, n_ctx).unwrap_or(weights);
        Self {
            weights_mib: weights.div_ceil(MIB),
            kv_mib: kv.div_ceil(MIB),
        }
    }

    /// Everything the run allocates. On CPU, and on a GPU that shares system
    /// memory, all of it is system RAM (CPU inference repacks the weights into
    /// private memory, so they are not left as reclaimable mapped pages).
    pub(super) fn total_mib(&self) -> u64 {
        self.weights_mib + self.kv_mib + WORKSPACE_MIB
    }

    /// The system RAM a run on `device` takes (`None` = the engine's choice):
    /// the workspace alone when a GPU with memory of its own holds the rest.
    pub(super) fn ram_mib(&self, device: Option<&str>, gpu: DedicatedGpu) -> u64 {
        if device != Some("cpu") && gpu.holds(self.total_mib()) {
            WORKSPACE_MIB
        } else {
            self.total_mib()
        }
    }
}

/// The f16 KV cache for `n_ctx` tokens: per layer, a key and a value vector per
/// KV head for every token. `None` when the file is not a readable GGUF or its
/// architecture does not state the sizes this way.
fn kv_cache_bytes(model: &Path, n_ctx: u64) -> Option<u64> {
    let file = std::fs::File::open(model).ok()?;
    kv_cache_from(&read_metadata(&mut BufReader::new(file))?, n_ctx)
}

fn kv_cache_from(meta: &HashMap<String, Value>, n_ctx: u64) -> Option<u64> {
    let Value::Text(arch) = meta.get("general.architecture")? else {
        return None;
    };
    let get = |name: &str| meta.get(&format!("{arch}.{name}"));
    let int = |name: &str| match get(name)? {
        Value::Int(n) => Some(*n),
        _ => None,
    };
    let layers = usize::try_from(int("block_count")?)
        .ok()
        .filter(|layers| *layers <= 4096)?;
    // A scalar applies to every layer; an array gives each layer its own.
    let per_layer = |name: &str| match get(name)? {
        Value::Int(n) => Some(vec![*n; layers]),
        Value::Ints(each) if each.len() >= layers => Some(each[..layers].to_vec()),
        _ => None,
    };
    let heads = per_layer("attention.head_count")?;
    let kv_heads = per_layer("attention.head_count_kv").unwrap_or_else(|| heads.clone());
    let embedding = int("embedding_length")?;
    let (key, value) = (int("attention.key_length"), int("attention.value_length"));
    let mut elements = 0u64;
    for (heads, kv_heads) in heads.into_iter().zip(kv_heads) {
        // A layer without attention has no heads and no cache.
        if kv_heads == 0 {
            continue;
        }
        let head = embedding.checked_div(heads)?;
        let per_token = key
            .unwrap_or(head)
            .checked_add(value.unwrap_or(head))?
            .checked_mul(kv_heads)?;
        elements = elements.checked_add(per_token)?;
    }
    elements.checked_mul(n_ctx)?.checked_mul(2)
}

/// A metadata value the estimate reads; everything else is skipped unparsed.
#[derive(Debug, PartialEq)]
enum Value {
    Int(u64),
    Ints(Vec<u64>),
    Text(String),
}

/// The metadata keys [`kv_cache_from`] reads, by suffix (the prefix is the
/// model's architecture name).
const WANTED: [&str; 7] = [
    "general.architecture",
    ".block_count",
    ".embedding_length",
    ".attention.head_count",
    ".attention.head_count_kv",
    ".attention.key_length",
    ".attention.value_length",
];

/// GGUF v2/v3 header metadata, little-endian. Bounds are generous limits on a
/// corrupt file's claims, not format rules.
fn read_metadata(r: &mut BufReader<impl Read + Seek>) -> Option<HashMap<String, Value>> {
    let mut magic = [0u8; 4];
    r.read_exact(&mut magic).ok()?;
    if &magic != b"GGUF" || !(2..=3).contains(&uint(r, 4)?) {
        return None;
    }
    let _tensors = uint(r, 8)?;
    let count = uint(r, 8)?;
    if count > 1 << 20 {
        return None;
    }
    let mut meta = HashMap::new();
    for _ in 0..count {
        let key = text(r, 1024)??;
        let keep = WANTED.iter().any(|wanted| key.ends_with(wanted));
        if let Some(value) = value(r, keep)? {
            meta.insert(key, value);
        }
    }
    Some(meta)
}

/// Reads or skips one typed value. Outer `None` is a malformed file; inner
/// `None` a value that was skipped or is not one the estimate reads.
fn value(r: &mut BufReader<impl Read + Seek>, keep: bool) -> Option<Option<Value>> {
    const STRING: u64 = 8;
    const ARRAY: u64 = 9;
    let kind = uint(r, 4)?;
    if kind == STRING {
        if keep {
            return Some(text(r, 256)?.map(Value::Text));
        }
        let len = uint(r, 8)?;
        skip(r, len)?;
        return Some(None);
    }
    if kind != ARRAY {
        let (size, integer) = scalar(kind)?;
        if integer && keep {
            return Some(Some(Value::Int(uint(r, size)?)));
        }
        skip(r, size)?;
        return Some(None);
    }
    let element = uint(r, 4)?;
    let count = uint(r, 8)?;
    if element == STRING {
        // The tokenizer's vocabulary: hundreds of thousands of short strings.
        if count > 1 << 26 {
            return None;
        }
        for _ in 0..count {
            let len = uint(r, 8)?;
            skip(r, len)?;
        }
        return Some(None);
    }
    let (size, integer) = scalar(element)?;
    if integer && keep && count <= 4096 {
        let each = (0..count).map(|_| uint(r, size)).collect::<Option<_>>()?;
        return Some(Some(Value::Ints(each)));
    }
    skip(r, count.checked_mul(size)?)?;
    Some(None)
}

/// A fixed-size type's byte size and whether it is an unsigned integer.
/// Signed, float and bool values are never ones the estimate reads.
fn scalar(kind: u64) -> Option<(u64, bool)> {
    Some(match kind {
        0 => (1, true),
        2 => (2, true),
        4 => (4, true),
        10 => (8, true),
        1 | 7 => (1, false),
        3 => (2, false),
        5 | 6 => (4, false),
        11 | 12 => (8, false),
        _ => return None,
    })
}

fn uint(r: &mut impl Read, size: u64) -> Option<u64> {
    let mut bytes = [0u8; 8];
    r.read_exact(&mut bytes[..size as usize]).ok()?;
    Some(u64::from_le_bytes(bytes))
}

/// A length-prefixed string: read when at most `limit` bytes of UTF-8, skipped
/// otherwise (inner `None`).
fn text(r: &mut BufReader<impl Read + Seek>, limit: u64) -> Option<Option<String>> {
    let len = uint(r, 8)?;
    if len > limit {
        skip(r, len)?;
        return Some(None);
    }
    let mut bytes = vec![0u8; len as usize];
    r.read_exact(&mut bytes).ok()?;
    Some(String::from_utf8(bytes).ok())
}

fn skip(r: &mut BufReader<impl Read + Seek>, bytes: u64) -> Option<()> {
    r.seek_relative(i64::try_from(bytes).ok()?).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A GGUF v3 header with these metadata entries, each already encoded.
    fn gguf(entries: &[Vec<u8>]) -> Vec<u8> {
        let mut bytes = b"GGUF".to_vec();
        bytes.extend(3u32.to_le_bytes());
        bytes.extend(0u64.to_le_bytes());
        bytes.extend((entries.len() as u64).to_le_bytes());
        entries.iter().for_each(|entry| bytes.extend(entry));
        bytes
    }
    fn key(name: &str, kind: u32) -> Vec<u8> {
        let mut bytes = (name.len() as u64).to_le_bytes().to_vec();
        bytes.extend(name.as_bytes());
        bytes.extend(kind.to_le_bytes());
        bytes
    }
    fn u32_entry(name: &str, value: u32) -> Vec<u8> {
        [key(name, 4), value.to_le_bytes().to_vec()].concat()
    }
    fn text_entry(name: &str, value: &str) -> Vec<u8> {
        [
            key(name, 8),
            (value.len() as u64).to_le_bytes().to_vec(),
            value.as_bytes().to_vec(),
        ]
        .concat()
    }
    fn array_entry(name: &str, element: u32, count: u64, body: Vec<u8>) -> Vec<u8> {
        [
            key(name, 9),
            element.to_le_bytes().to_vec(),
            count.to_le_bytes().to_vec(),
            body,
        ]
        .concat()
    }
    fn kv(bytes: Vec<u8>, n_ctx: u64) -> Option<u64> {
        let meta = read_metadata(&mut BufReader::new(std::io::Cursor::new(bytes)))?;
        kv_cache_from(&meta, n_ctx)
    }

    /// 36 layers of 8 KV heads over a 4096-wide embedding with 32 heads: the
    /// shape of an 8B Qwen3 model.
    fn model_8b() -> Vec<Vec<u8>> {
        vec![
            text_entry("general.architecture", "qwen3vl"),
            u32_entry("qwen3vl.block_count", 36),
            u32_entry("qwen3vl.embedding_length", 4096),
            u32_entry("qwen3vl.attention.head_count", 32),
            u32_entry("qwen3vl.attention.head_count_kv", 8),
        ]
    }

    #[test]
    fn kv_cache_is_a_key_and_a_value_per_kv_head_per_layer_per_token_at_f16() {
        // Head width 4096 / 32 = 128; 2 × 128 × 8 heads × 36 layers × 2 bytes.
        let per_token = 2 * 128 * 8 * 36 * 2;
        assert_eq!(kv(gguf(&model_8b()), 8192), Some(per_token * 8192));
        // Stated key and value widths replace the embedding-derived one.
        let mut stated = model_8b();
        stated.push(u32_entry("qwen3vl.attention.key_length", 64));
        stated.push(u32_entry("qwen3vl.attention.value_length", 32));
        assert_eq!(kv(gguf(&stated), 1), Some((64 + 32) * 8 * 36 * 2));
        // No KV head count: every head keeps its own.
        let mut plain = model_8b();
        plain.pop();
        assert_eq!(kv(gguf(&plain), 1), Some(2 * 128 * 32 * 36 * 2));
    }

    #[test]
    fn per_layer_head_counts_are_summed_and_a_layer_without_attention_adds_nothing() {
        let counts = |each: [u32; 3]| each.iter().flat_map(|n| n.to_le_bytes()).collect();
        let entries = vec![
            text_entry("general.architecture", "x"),
            u32_entry("x.block_count", 3),
            u32_entry("x.embedding_length", 1024),
            array_entry("x.attention.head_count", 4, 3, counts([16, 0, 8])),
            array_entry("x.attention.head_count_kv", 4, 3, counts([4, 0, 8])),
        ];
        // Layer 0: width 64 × 4 heads; layer 2: width 128 × 8 heads.
        assert_eq!(kv(gguf(&entries), 1), Some((2 * 64 * 4 + 2 * 128 * 8) * 2));
    }

    #[test]
    fn values_the_estimate_does_not_read_are_skipped_whatever_their_type() {
        let mut vocabulary = Vec::new();
        for token in ["a", "bc", ""] {
            vocabulary.extend((token.len() as u64).to_le_bytes());
            vocabulary.extend(token.as_bytes());
        }
        let mut entries = vec![
            text_entry("general.name", &"n".repeat(2000)),
            array_entry("tokenizer.ggml.tokens", 8, 3, vocabulary),
            array_entry("tokenizer.ggml.scores", 6, 2, vec![0; 8]),
            [key("general.alignment", 10), 32u64.to_le_bytes().to_vec()].concat(),
            [key("x.rope.scale", 6), 1f32.to_le_bytes().to_vec()].concat(),
            [key("x.flag", 7), vec![1]].concat(),
        ];
        entries.extend(model_8b());
        assert_eq!(kv(gguf(&entries), 1), kv(gguf(&model_8b()), 1));
    }

    #[test]
    fn a_file_that_is_not_a_readable_gguf_has_no_kv_cache_size() {
        assert_eq!(kv(b"not a model".to_vec(), 1), None);
        let mut cut = gguf(&model_8b());
        cut.truncate(cut.len() - 2);
        assert_eq!(kv(cut, 1), None);
        // No architecture name to look the sizes up under.
        assert_eq!(kv(gguf(&model_8b()[1..]), 1), None);
    }

    fn run(weights_mib: u64, kv_mib: u64) -> RunMemory {
        RunMemory {
            weights_mib,
            kv_mib,
        }
    }

    #[test]
    fn weights_on_a_gpu_with_its_own_memory_cost_system_ram_only_the_workspace() {
        let memory = run(6000, 1152);
        let all = memory.total_mib();
        assert_eq!(all, 6000 + 1152 + WORKSPACE_MIB);
        assert_eq!(
            memory.ram_mib(None, DedicatedGpu::Sized(all)),
            WORKSPACE_MIB
        );
        assert_eq!(
            memory.ram_mib(Some("CUDA0"), DedicatedGpu::Unsized),
            WORKSPACE_MIB
        );
        // Shared memory, a card too small for the model, and an explicit CPU
        // run all hold the model in system RAM.
        assert_eq!(memory.ram_mib(None, DedicatedGpu::None), all);
        assert_eq!(memory.ram_mib(None, DedicatedGpu::Sized(all - 1)), all);
        assert_eq!(memory.ram_mib(Some("cpu"), DedicatedGpu::Unsized), all);
    }

    #[test]
    fn an_unreadable_header_charges_the_weights_again_for_the_kv_cache() {
        let dir = tempfile::tempdir().unwrap();
        let (model, mmproj) = (dir.path().join("m.gguf"), dir.path().join("p.gguf"));
        std::fs::write(&model, vec![0u8; 3 << 20]).unwrap();
        std::fs::write(&mmproj, vec![0u8; 1 << 20]).unwrap();
        let memory = RunMemory::of(&model, &mmproj, 8192);
        assert_eq!(memory.total_mib(), 4 + 4 + WORKSPACE_MIB);
    }
}
