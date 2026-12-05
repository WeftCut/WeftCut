import { describe, it, expect } from "vitest";
import { createSpeechConfigStore, toSpeechBackendSnapshot, toVoiceoverArgs } from "./speech-config";
import { freshModelSettings } from "./model-settings";
import { ELEVENLABS_VOICEOVER_MODELS } from "../shared/inference-models";
import { errno, memAtomicFs as memFs } from "./state/__tests__/fixtures/memAtomicIo";

const PATH = "/cfg/speech_config.json";
const DIR = "/cfg";

const store = (seed?: Record<string, string>) =>
  createSpeechConfigStore({ ...memFs(seed), path: PATH, dir: DIR });

describe("speech-config store", () => {
  it("saves by handing the whole file to the fs atomic replace, never a temp of its own", () => {
    const { fs, writes } = memFs();
    createSpeechConfigStore({ fs, path: PATH, dir: DIR }).apply({ preferred_engine: "whisper_cpp" });
    expect(new Set(writes)).toEqual(new Set([PATH]));
  });

  it("a save another process blocks leaves the previous file and no temp behind", () => {
    const { fs, files, io } = memFs();
    const s = createSpeechConfigStore({ fs, path: PATH, dir: DIR });
    s.apply({ preferred_engine: "whisper_cpp" });
    const saved = files.get(PATH);
    io.fail("rename", errno("EPERM"));
    expect(() => s.apply({ preferred_engine: "auto" })).toThrow("EPERM");
    expect(files.get(PATH)).toBe(saved);
    expect([...files.keys()]).toEqual([PATH]);
  });

  it("defaults to auto with no local engines when no file", () => {
    expect(store().get()).toEqual({ preferred_engine: "auto", local: {} });
  });

  // The project-specific hazard: an OLD config lacking preferred_engine must
  // load as "auto", NEVER undefined (an undefined selector value blanks the UI).
  it("backfills preferred_engine to auto when the field is missing", () => {
    const s = store({ [PATH]: '{ "local": {} }' });
    expect(s.get().preferred_engine).toBe("auto");
  });

  it("backfills auto for a wrong-typed / unrecognized preferred_engine", () => {
    expect(store({ [PATH]: '{ "preferred_engine": true }' }).get().preferred_engine).toBe("auto");
    expect(store({ [PATH]: '{ "preferred_engine": "bogus" }' }).get().preferred_engine).toBe("auto");
  });

  it("corrupt file falls back to defaults (no throw)", () => {
    expect(store({ [PATH]: "{ not valid json" }).get()).toEqual({
      preferred_engine: "auto",
      local: {},
    });
  });

  it("preferred_engine round-trips through an independent reader", () => {
    const { fs, files } = memFs();
    const s = createSpeechConfigStore({ fs, path: PATH, dir: DIR });
    expect(s.apply({ preferred_engine: "whisper_cpp" }).preferred_engine).toBe("whisper_cpp");
    expect(createSpeechConfigStore({ fs, path: PATH, dir: DIR }).get().preferred_engine).toBe(
      "whisper_cpp",
    );
    expect(files.has(PATH + ".tmp")).toBe(false);
  });

  it("sets, reads back, and clears a local engine config", () => {
    const { fs } = memFs();
    const s = createSpeechConfigStore({ fs, path: PATH, dir: DIR });
    const after = s.apply({
      local: {
        backend: "whisper_cpp",
        config: { binary: " /opt/w/whisper-cli ", model: "/opt/w/ggml.bin", device: "cpu", threads: 8 },
      },
    });
    expect(after.local.whisper_cpp).toEqual({
      binary: "/opt/w/whisper-cli", // trimmed
      model: "/opt/w/ggml.bin",
      device: "cpu",
      threads: 8,
    });
    // Independent reader sees the persisted value.
    expect(createSpeechConfigStore({ fs, path: PATH, dir: DIR }).get().local.whisper_cpp.model).toBe(
      "/opt/w/ggml.bin",
    );
    // Clearing removes the entry.
    const cleared = s.apply({ local: { backend: "whisper_cpp", config: null } });
    expect(cleared.local.whisper_cpp).toBeUndefined();
  });

  // FunASR's model bundle adds a tokens.txt path; it must round-trip.
  it("sets and reads back a FunASR local config with a tokens path", () => {
    const { fs } = memFs();
    const s = createSpeechConfigStore({ fs, path: PATH, dir: DIR });
    const after = s.apply({
      local: {
        backend: "funasr",
        config: {
          binary: "/opt/sherpa/sherpa-onnx-offline",
          model: "/opt/sherpa/paraformer.onnx",
          tokens: " /opt/sherpa/tokens.txt ",
        },
      },
    });
    expect(after.local.funasr).toEqual({
      binary: "/opt/sherpa/sherpa-onnx-offline",
      model: "/opt/sherpa/paraformer.onnx",
      tokens: "/opt/sherpa/tokens.txt", // trimmed
    });
    // Independent reader sees the persisted tokens path.
    expect(
      createSpeechConfigStore({ fs, path: PATH, dir: DIR }).get().local.funasr.tokens,
    ).toBe("/opt/sherpa/tokens.txt");
  });

  // ADDITIVE-FIELD SAFETY: an OLD speech_config.json whose local entry predates
  // `tokens` must load fine (tokens simply undefined) — never blank/throw.
  it("loads a pre-tokens local entry with tokens undefined", () => {
    const s = store({
      [PATH]:
        '{ "preferred_engine": "auto", "local": { "funasr": { "binary": "/b", "model": "/m" } } }',
    });
    const entry = s.get().local.funasr;
    expect(entry).toEqual({ binary: "/b", model: "/m" });
    expect(entry.tokens).toBeUndefined();
  });

  it("omits a blank tokens path", () => {
    const { fs } = memFs();
    const s = createSpeechConfigStore({ fs, path: PATH, dir: DIR });
    const after = s.apply({
      local: { backend: "funasr", config: { binary: "/b", model: "/m", tokens: "   " } },
    });
    expect(after.local.funasr).toEqual({ binary: "/b", model: "/m" });
  });

  it("drops a local entry with neither binary nor model", () => {
    const s = store({
      [PATH]: '{ "preferred_engine": "auto", "local": { "whisper_cpp": { "binary": "", "model": "" } } }',
    });
    expect(s.get().local.whisper_cpp).toBeUndefined();
  });

  it("omits blank device and non-positive threads", () => {
    const { fs } = memFs();
    const s = createSpeechConfigStore({ fs, path: PATH, dir: DIR });
    const after = s.apply({
      local: { backend: "whisper_cpp", config: { binary: "/b", model: "/m", device: "  ", threads: 0 } },
    });
    expect(after.local.whisper_cpp).toEqual({ binary: "/b", model: "/m" });
  });
});

describe("toSpeechBackendSnapshot", () => {
  it("merges the keys, every local engine and the endpoint into the wire shape", () => {
    expect(toSpeechBackendSnapshot({
      local: {
        whisper_cpp: { binary: "w", model: "m", device: "cpu", threads: 4 },
        funasr: { binary: "s", model: "p", tokens: "t" },
      },
      apiKeys: { openai: " sk-x ", elevenlabs: "xi-y" },
      endpoint: { url: "http://h/v1/audio/transcriptions", model: "large-v3", timeout_s: 900 },
      endpointKey: "ek",
    })).toEqual({
      openai: { kind: "api_key", key: "sk-x" },
      elevenlabs: { kind: "api_key", key: "xi-y" },
      whisper_cpp: { kind: "local", binary: "w", model: "m", device: "cpu", threads: 4 },
      funasr: { kind: "local", binary: "s", model: "p", tokens: "t" },
      byo_endpoint: { kind: "endpoint", url: "http://h/v1/audio/transcriptions", api_key: "ek", model: "large-v3", timeout_s: 900 },
    });
  });

  it("leaves blank secrets and an unset endpoint out instead of sending them empty", () => {
    expect(toSpeechBackendSnapshot({
      local: {},
      apiKeys: { openai: "  ", elevenlabs: undefined },
      endpoint: { url: "http://h/inference", model: "" },
      endpointKey: "",
    })).toEqual({ byo_endpoint: { kind: "endpoint", url: "http://h/inference" } });
    expect(toSpeechBackendSnapshot({ local: {}, apiKeys: { openai: null }, endpoint: { url: " " } })).toEqual({});
    expect(toSpeechBackendSnapshot({ local: {} })).toEqual({});
  });
});

// ADR 0184: voiceover runs the selected provider and nothing else. With both
// providers' keys saved, only the selected one's key travels, and with none
// selected nothing does — no key stands in for a selection.
describe("toVoiceoverArgs", () => {
  const keys = { openai: "sk-a", elevenlabs: "xi-b" };
  const builtin = (id: string) => freshModelSettings().profiles.find(p => p.id === id)!;
  it("carries only the selected provider, its stored model and its key", () => {
    expect(toVoiceoverArgs({ ...builtin("elevenlabs-tts"), ttsModel: "eleven_flash_v2_5" }, keys)).toEqual({
      speech_config: { elevenlabs: { kind: "api_key", key: "xi-b" } }, voiceover_backend: "elevenlabs",
      voiceover_model: "eleven_flash_v2_5",
    });
    // OpenAI runs its one model: nothing to name.
    expect(toVoiceoverArgs(builtin("openai-tts"), keys)).toEqual({
      speech_config: { openai: { kind: "api_key", key: "sk-a" } }, voiceover_backend: "openai", voiceover_model: null,
    });
  });
  it("runs the provider's default model when none is stored", () => {
    const defaultModel = ELEVENLABS_VOICEOVER_MODELS[0]!.id;
    expect(toVoiceoverArgs(builtin("elevenlabs-tts"), keys).voiceover_model).toBe(defaultModel);
    const unset = builtin("elevenlabs-tts");
    delete unset.ttsModel;
    expect(toVoiceoverArgs(unset, keys).voiceover_model).toBe(defaultModel);
  });
  it("selects nothing without a selection, whatever keys are saved", () => {
    expect(toVoiceoverArgs(null, keys)).toEqual({ speech_config: {}, voiceover_backend: null, voiceover_model: null });
  });
});
