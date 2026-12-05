import { describe, expect, it } from "vitest";
import { builtinKeyTag, createModelSettingsStore, freshModelSettings, migrateModelSettings, verifiedIdentity, type StoredKeys } from "./model-settings";
import { modelProfileToVlmSnapshot } from "./vlm-config";
import { VLM_CONFIG_DEFAULTS } from "../shared/vlm-config";
import { ELEVENLABS_VOICEOVER_MODELS, MODEL_DEFINITIONS } from "../shared/inference-models";
import { errno, memAtomicFs } from "./state/__tests__/fixtures/memAtomicIo";

const managed = (id: string) => ({ binary: `C:/managed/${id}/run.exe`, model: `C:/managed/${id}/model` });
const NO_KEYS: StoredKeys = { hasKey: () => false, copyKey: () => {} };
const ALL_KEYS: StoredKeys = { hasKey: () => true, copyKey: () => {} };
describe("model settings migration", () => {
  it("persists an explicit None across restart even when verified profiles remain", () => {
    const files = new Map<string, string>();
    const factory = () => createModelSettingsStore({ dir: "/config", path: "/config/models.json", migrate: freshModelSettings, keys: NO_KEYS,
      fs: { exists: p => files.has(p), readFile: p => files.get(p)!, writeFile: (p, s) => { files.set(p, s); }, mkdirp: () => {} } });
    const store = factory(), state = store.get();
    state.profiles[0]!.verified = true;
    state.active.speech = "whisper-base"; store.set(state);
    state.active.speech = null; store.set(state);
    const restored = factory().get();
    expect(restored.active).toEqual({ speech: null, vlm: null, voiceover: null });
    expect(restored.profiles[0]?.verified).toBe(true);
  });
  it("keeps a fresh installation inactive", () => {
    const next = migrateModelSettings({ speech: { preferred_engine: "auto", local: {} }, vlm: VLM_CONFIG_DEFAULTS,
      managedLocal: managed, exists: () => true, keys: NO_KEYS });
    expect(next.active).toEqual({ speech: null, vlm: null, voiceover: null });
  });
  it("preserves manual model paths and resolves legacy auto only once", () => {
    const next = migrateModelSettings({ speech: { preferred_engine: "auto", local: { whisper_cpp: { binary: "C:/my/run.exe", model: "D:/my/model.bin" } } },
      vlm: VLM_CONFIG_DEFAULTS, managedLocal: managed, exists: () => true, keys: ALL_KEYS });
    expect(next.active.speech).toBe("openai-whisper");
    expect(next.profiles.find(p => p.id === "custom-legacy-whisper_cpp")?.local?.model).toBe("D:/my/model.bin");
    expect(next.profiles.find(p => p.id === "whisper-base")?.custom).toBeUndefined();
  });
  it("keeps an explicit unavailable selection instead of switching to a cloud key", () => {
    const next = migrateModelSettings({ speech: { preferred_engine: "whisper_cpp", local: {} }, vlm: VLM_CONFIG_DEFAULTS,
      managedLocal: managed, exists: () => false, keys: ALL_KEYS });
    expect(next.active.speech).toBe("whisper-base");
  });
  it("recognizes managed files and retains their tuning", () => {
    const next = migrateModelSettings({ speech: { preferred_engine: "whisper_cpp", local: { whisper_cpp: { ...managed("whisper-base"), threads: 8 } } },
      vlm: VLM_CONFIG_DEFAULTS, managedLocal: managed, exists: () => true, keys: NO_KEYS });
    expect(next.active.speech).toBe("whisper-base");
    expect(next.profiles.find(p => p.id === "whisper-base")?.local?.threads).toBe(8);
  });
  it("moves an endpoint to an independent credential tag without copying its secret into config", () => {
    const copies: string[][] = [];
    const next = migrateModelSettings({ speech: { preferred_engine: "auto", local: {} },
      vlm: { ...VLM_CONFIG_DEFAULTS, preferred_engine: "byo_endpoint", endpoint: { url: "http://localhost/v1/chat/completions", model: "my-model" } },
      managedLocal: managed, exists: () => true, keys: { hasKey: () => false, copyKey: (a, b) => { copies.push([a, b]); } } });
    expect(next.active.vlm).toBe("custom-legacy-endpoint");
    expect(copies).toEqual([["vlm_endpoint", "model-custom-legacy-endpoint"]]);
    expect(next.profiles.find(p => p.id === next.active.vlm)?.name).toBe("my-model");
  });
  // A legacy VLM engine configured one field at a time could be saved with a
  // blank projector. Migration keeps the explicit selection (files disappearing
  // must never re-pick a model) and carries the blank through — but the RELOAD
  // sanitizes a blank path away, so from the second launch on the ACTIVE
  // profile legitimately has no `mmproj` key at all. `mmproj` is required by the
  // Rust `BackendConfig::Local`, so the snapshot must still carry it as an
  // empty path: omit the field and serde rejects the whole map, turning one
  // under-configured model into an unparseable config for every describe.
  it("keeps a legacy vision selection whose projector was never configured", () => {
    const files = new Map<string, string>();
    const store = () => createModelSettingsStore({ dir: "/config", path: "/config/models.json",
      migrate: () => migrateModelSettings({ speech: { preferred_engine: "auto", local: {} },
        vlm: { ...VLM_CONFIG_DEFAULTS, preferred_engine: "qwen3_vl", local: { qwen3_vl: { binary: "C:/my/llama.exe", model: "C:/my/q.gguf", mmproj: "" } } },
        managedLocal: managed, exists: () => true, keys: NO_KEYS }),
      keys: NO_KEYS,
      fs: { exists: p => files.has(p), readFile: p => files.get(p)!, writeFile: (p, s) => { files.set(p, s); }, mkdirp: () => {} } });
    expect(store().get().active.vlm).toBe("custom-legacy-qwen3_vl");
    const reloaded = store().get();
    expect(reloaded.active.vlm).toBe("custom-legacy-qwen3_vl");
    const profile = reloaded.profiles.find(p => p.id === reloaded.active.vlm)!;
    expect(profile.local?.mmproj).toBeUndefined();
    expect(modelProfileToVlmSnapshot(profile).qwen3_vl).toEqual({
      kind: "local", binary: "C:/my/llama.exe", model: "C:/my/q.gguf", mmproj: "",
    });
  });
  it("round-trips an endpoint's request timeout and drops one out of range", () => {
    const files = new Map<string, string>();
    const factory = () => createModelSettingsStore({ dir: "/config", path: "/config/models.json", migrate: freshModelSettings, keys: NO_KEYS,
      fs: { exists: p => files.has(p), readFile: p => files.get(p)!, writeFile: (p, s) => { files.set(p, s); }, mkdirp: () => {} } });
    const store = factory(); const state = store.get();
    const ep = (id: string, timeout_s: number) => ({ id, name: id, family: "vlm" as const, backend: "byo_endpoint" as const, locality: "online" as const,
      custom: true, artifacts: [], endpoint: { url: "http://local/v1/chat/completions", model: "a", timeout_s } });
    state.profiles.push(ep("custom-slow", 900), ep("custom-bogus", 5), ep("custom-fraction", 30.5));
    store.set(state);
    const restored = factory().get();
    expect(restored.profiles.find(p => p.id === "custom-slow")?.endpoint?.timeout_s).toBe(900);
    expect(restored.profiles.find(p => p.id === "custom-bogus")?.endpoint).not.toHaveProperty("timeout_s");
    expect(restored.profiles.find(p => p.id === "custom-fraction")?.endpoint).not.toHaveProperty("timeout_s");
  });
  it("round-trips a vision endpoint's batching and drops values out of range", () => {
    const files = new Map<string, string>();
    const factory = () => createModelSettingsStore({ dir: "/config", path: "/config/models.json", migrate: freshModelSettings, keys: NO_KEYS,
      fs: { exists: p => files.has(p), readFile: p => files.get(p)!, writeFile: (p, s) => { files.set(p, s); }, mkdirp: () => {} } });
    const store = factory(); const state = store.get();
    const ep = (id: string, frames_per_request: number, concurrency: number) => ({ id, name: id, family: "vlm" as const, backend: "byo_endpoint" as const,
      locality: "online" as const, custom: true, artifacts: [], endpoint: { url: "http://local/v1/chat/completions", model: "a", frames_per_request, concurrency } });
    state.profiles.push(ep("custom-big", 48, 3), ep("custom-bogus", 100, 0));
    store.set(state);
    const restored = factory().get();
    expect(restored.profiles.find(p => p.id === "custom-big")?.endpoint).toMatchObject({ frames_per_request: 48, concurrency: 3 });
    const bogus = restored.profiles.find(p => p.id === "custom-bogus")?.endpoint;
    expect(bogus).not.toHaveProperty("frames_per_request");
    expect(bogus).not.toHaveProperty("concurrency");
    // Batching is run tuning: not what verification vouches for.
    const endpoint = { url: "http://h/v1/chat/completions", model: "m" };
    expect(JSON.stringify(verifiedIdentity({ backend: "byo_endpoint", endpoint: { ...endpoint, frames_per_request: 8, concurrency: 2 } })))
      .toBe(JSON.stringify(verifiedIdentity({ backend: "byo_endpoint", endpoint })));
  });
  // Fingerprints stored before the timeout existed must keep matching, and a
  // timeout-only edit must not read as a different verified model.
  it("leaves the request timeout out of what verification vouches for", () => {
    const endpoint = { url: "http://h/v1/chat/completions", model: "m" };
    const before = JSON.stringify({ backend: "byo_endpoint", local: undefined, endpoint });
    expect(JSON.stringify(verifiedIdentity({ backend: "byo_endpoint", endpoint }))).toBe(before);
    expect(JSON.stringify(verifiedIdentity({ backend: "byo_endpoint", endpoint: { ...endpoint, timeout_s: 600 } }))).toBe(before);
    expect(JSON.stringify(verifiedIdentity({ backend: "byo_endpoint", endpoint: { ...endpoint, model: "n" } }))).not.toBe(before);
  });
  // Both families have a built-in `byo_endpoint`; a key typed for the
  // transcription server must never be what the vision endpoint sends.
  it("gives each family's built-in endpoint its own credential tag", () => {
    expect(builtinKeyTag("vlm", "byo_endpoint")).toBe("vlm_endpoint");
    expect(builtinKeyTag("speech", "byo_endpoint")).toBe("speech_endpoint");
    expect(builtinKeyTag("speech", "openai")).toBe("openai");
    // One key per provider, whichever family reads it (ADR 0184).
    expect(builtinKeyTag("voiceover", "openai")).toBe("openai");
    expect(builtinKeyTag("speech", "elevenlabs")).toBe("elevenlabs");
    expect(builtinKeyTag("voiceover", "elevenlabs")).toBe("elevenlabs");
    expect(builtinKeyTag("speech", "whisper_cpp")).toBeUndefined();
    const files = new Map<string, string>();
    const factory = () => createModelSettingsStore({ dir: "/config", path: "/config/models.json", migrate: freshModelSettings, keys: NO_KEYS,
      fs: { exists: p => files.has(p), readFile: p => files.get(p)!, writeFile: (p, s) => { files.set(p, s); }, mkdirp: () => {} } });
    factory().set(freshModelSettings());
    const restored = factory().get();
    expect(restored.profiles.find(p => p.id === "speech-online")?.keyTag).toBe("speech_endpoint");
    expect(restored.profiles.find(p => p.id === "vlm-online")?.keyTag).toBe("vlm_endpoint");
    const tagOf = (id: string) => restored.profiles.find(p => p.id === id)?.keyTag;
    expect(tagOf("openai-tts")).toBe(tagOf("openai-whisper"));
    expect(tagOf("elevenlabs-tts")).toBe(tagOf("elevenlabs-scribe"));
    expect(tagOf("elevenlabs-tts")).not.toBe(tagOf("openai-tts"));
  });
  // Fingerprints stored for profiles without a model keep matching; the model
  // is vouched for where a profile has one.
  it("puts a voiceover model in what verification vouches for, and nothing else gains one", () => {
    const endpoint = { url: "http://h/v1/chat/completions", model: "m" };
    expect(JSON.stringify(verifiedIdentity({ backend: "byo_endpoint", endpoint })))
      .toBe(JSON.stringify({ backend: "byo_endpoint", local: undefined, endpoint }));
    expect(JSON.stringify(verifiedIdentity({ backend: "elevenlabs", ttsModel: "eleven_v4" })))
      .not.toBe(JSON.stringify(verifiedIdentity({ backend: "elevenlabs", ttsModel: "eleven_flash_v2_5" })));
  });
  it("keeps a chosen voiceover model across restart; an absent or unknown one reads as the default", () => {
    const defaultModel = MODEL_DEFINITIONS.find(d => d.id === "elevenlabs-tts")!.ttsModel;
    expect(defaultModel).toBe(ELEVENLABS_VOICEOVER_MODELS[0]!.id);
    const files = new Map<string, string>();
    const factory = () => createModelSettingsStore({ dir: "/config", path: "/config/models.json", migrate: freshModelSettings, keys: NO_KEYS,
      fs: { exists: p => files.has(p), readFile: p => files.get(p)!, writeFile: (p, s) => { files.set(p, s); }, mkdirp: () => {} } });
    const state = factory().get();
    expect(state.profiles.find(p => p.id === "elevenlabs-tts")?.ttsModel).toBe(defaultModel);
    state.profiles.find(p => p.id === "elevenlabs-tts")!.ttsModel = "eleven_multilingual_v2";
    factory().set(state);
    expect(factory().get().profiles.find(p => p.id === "elevenlabs-tts")?.ttsModel).toBe("eleven_multilingual_v2");
    const modelOnDisk = (ttsModel: unknown) => {
      files.set("/config/models.json", JSON.stringify({ version: 1, active: { speech: null, vlm: null, voiceover: "elevenlabs-tts" },
        profiles: [{ id: "elevenlabs-tts", ...(ttsModel === undefined ? {} : { ttsModel }) }, { id: "openai-tts", ttsModel: "eleven_v4" }] }));
      return factory().get();
    };
    for (const stored of [undefined, "eleven_unknown", 3]) {
      const restored = modelOnDisk(stored);
      expect(restored.profiles.find(p => p.id === "elevenlabs-tts")?.ttsModel, String(stored)).toBe(defaultModel);
      expect(restored.active.voiceover).toBe("elevenlabs-tts");
    }
    // A profile that runs one model never gains one from the file.
    expect(modelOnDisk(undefined).profiles.find(p => p.id === "openai-tts")).not.toHaveProperty("ttsModel");
  });
  // Catalog entries reach a settings file written before they existed: the
  // store starts from the catalog and overlays what is on disk.
  it("offers the speech endpoint to a settings file that predates it, and reloads a custom one", () => {
    const files = new Map<string, string>([["/config/models.json", JSON.stringify({ version: 1, active: { speech: "whisper-base", vlm: null },
      profiles: [{ id: "whisper-base" }, { id: "custom-stt", name: "Intranet", family: "speech", backend: "byo_endpoint", custom: true,
        endpoint: { url: "http://10.0.0.5:8080/inference", model: "", timeout_s: 1200 } }] })]]);
    const store = createModelSettingsStore({ dir: "/config", path: "/config/models.json", migrate: freshModelSettings, keys: NO_KEYS,
      fs: { exists: p => files.has(p), readFile: p => files.get(p)!, writeFile: (p, s) => { files.set(p, s); }, mkdirp: () => {} } });
    const state = store.get();
    expect(state.profiles.find(p => p.id === "speech-online")).toMatchObject({ family: "speech", backend: "byo_endpoint", locality: "online" });
    const custom = state.profiles.find(p => p.id === "custom-stt")!;
    expect(custom).toMatchObject({ locality: "online", keyTag: "model-custom-stt", endpoint: { url: "http://10.0.0.5:8080/inference", model: "", timeout_s: 1200 } });
    expect(state.active.speech).toBe("whisper-base");
  });
  it("reloads custom models while refusing forged catalog and credential references", () => {
    const files = new Map<string, string>();
    const factory = () => createModelSettingsStore({ dir: "/config", path: "/config/models.json", migrate: freshModelSettings, keys: NO_KEYS,
      fs: { exists: p => files.has(p), readFile: p => files.get(p)!, writeFile: (p, s) => { files.set(p, s); }, mkdirp: () => {} } });
    const store = factory(); const state = store.get();
    state.profiles.push({ id: "custom-legacy-qwen3_vl", name: "Own model", family: "vlm", backend: "byo_endpoint", locality: "online", custom: true,
      artifacts: ["evil-runtime"], keyTag: "openai", endpoint: { url: "http://local/v1/chat/completions", model: "a" } });
    state.active.vlm = "custom-legacy-qwen3_vl"; store.set(state);
    const restored = factory().get();
    expect(restored.active.vlm).toBe("custom-legacy-qwen3_vl");
    const custom = restored.profiles.find(p => p.id === "custom-legacy-qwen3_vl")!;
    expect(custom.artifacts).toEqual([]); expect(custom.keyTag).toBe("model-custom-legacy-qwen3_vl");
  });
  // Voiceover runs only its built-in providers, and an ElevenLabs profile
  // reads the provider's one key: neither has a custom profile to reload.
  it("drops a custom voiceover or ElevenLabs profile on reload", () => {
    const files = new Map<string, string>([["/config/models.json", JSON.stringify({ version: 1, active: { speech: "custom-eleven", vlm: null, voiceover: "custom-voice" },
      profiles: [{ id: "custom-eleven", name: "A", family: "speech", backend: "elevenlabs", custom: true },
        { id: "custom-voice", name: "B", family: "voiceover", backend: "openai", custom: true }] })]]);
    const restored = createModelSettingsStore({ dir: "/config", path: "/config/models.json", migrate: freshModelSettings, keys: ALL_KEYS,
      fs: { exists: p => files.has(p), readFile: p => files.get(p)!, writeFile: (p, s) => { files.set(p, s); }, mkdirp: () => {} } }).get();
    expect(restored.profiles.some(p => p.custom)).toBe(false);
    expect(restored.active).toEqual({ speech: null, vlm: null, voiceover: null });
  });
  // A selection naming an id this build does not have (another build's
  // per-model ElevenLabs entries) reads as None, not as a crash or a
  // substitute; the stored `voiceover` is a choice already made, so the
  // migration does not pick one either.
  it("reads a voiceover selection of an id it does not know as None", () => {
    for (const id of ["elevenlabs-tts-v4", "elevenlabs-tts-multilingual-v2", "elevenlabs-tts-flash-v2-5"]) {
      const files = new Map<string, string>([["/config/models.json", JSON.stringify({ version: 1, active: { speech: null, vlm: null, voiceover: id },
        profiles: [{ id, name: "ElevenLabs", family: "voiceover", backend: "elevenlabs", ttsModel: "eleven_v4", verified: true }] })]]);
      const restored = createModelSettingsStore({ dir: "/config", path: "/config/models.json", migrate: freshModelSettings, keys: ALL_KEYS,
        fs: { exists: p => files.has(p), readFile: p => files.get(p)!, writeFile: (p, s) => { files.set(p, s); }, mkdirp: () => {} } }).get();
      expect(restored.active.voiceover, id).toBeNull();
      expect(restored.profiles.map(p => p.id)).not.toContain(id);
    }
  });
});

describe("model settings file", () => {
  const PATH = "/config/models.json";
  const storeOver = (fs: ReturnType<typeof memAtomicFs>["fs"]) =>
    createModelSettingsStore({ dir: "/config", path: PATH, migrate: freshModelSettings, keys: NO_KEYS, fs });

  it("saves by handing the whole file to the fs atomic replace, never a temp of its own", () => {
    const { fs, writes } = memAtomicFs();
    const store = storeOver(fs);
    store.set(store.get());
    expect(new Set(writes)).toEqual(new Set([PATH]));
  });

  it("a save another process blocks leaves the previous file, the cached settings and no temp behind", () => {
    const { fs, files, io } = memAtomicFs();
    const store = storeOver(fs);
    const state = store.get();
    store.set(state);
    const saved = files.get(PATH);
    io.fail("rename", errno("EPERM"));
    expect(() => store.set({ ...state, active: { ...state.active, speech: "whisper-base" } })).toThrow("EPERM");
    expect(files.get(PATH)).toBe(saved);
    expect([...files.keys()]).toEqual([PATH]);
    expect(store.get().active.speech).toBe(state.active.speech);
  });
});

/** ADR 0184's one-shot migration: settings saved before voiceover was a family
 *  select OpenAI voiceover exactly when voiceover worked for them. */
describe("voiceover selection migration", () => {
  /** A settings file as an earlier build wrote it: no `voiceover` in `active`. */
  function earlier(active: { speech: string | null }, profiles: unknown[] = []) {
    return new Map<string, string>([["/config/models.json", JSON.stringify({ version: 1, active: { ...active, vlm: null }, profiles })]]);
  }
  function keyring(tags: string[]) {
    const held = new Set(tags);
    const copies: string[][] = [];
    const keys: StoredKeys = { hasKey: tag => held.has(tag), copyKey: (from, to) => { copies.push([from, to]); held.add(to); } };
    return { held, copies, keys };
  }
  function storeOver(files: Map<string, string>, keys: StoredKeys) {
    return createModelSettingsStore({ dir: "/config", path: "/config/models.json", migrate: freshModelSettings, keys,
      fs: { exists: p => files.has(p), readFile: p => files.get(p)!, writeFile: (p, s) => { files.set(p, s); }, mkdirp: () => {} } });
  }
  const savedVoiceover = (files: Map<string, string>) => (JSON.parse(files.get("/config/models.json")!) as { active: Record<string, unknown> }).active.voiceover;

  it("selects OpenAI for a key under the openai tag, whatever transcribes, and saves the choice", () => {
    const files = earlier({ speech: "whisper-base" });
    const { keys, copies } = keyring(["openai"]);
    expect(storeOver(files, keys).get().active.voiceover).toBe("openai-tts");
    expect(savedVoiceover(files)).toBe("openai-tts");
    expect(copies).toEqual([]);
  });

  it("selects OpenAI for the active custom OpenAI transcription profile's key, copied to openai", () => {
    const files = earlier({ speech: "custom-mine" }, [{ id: "custom-mine", name: "Mine", family: "speech", backend: "openai", custom: true }]);
    const { keys, copies } = keyring(["model-custom-mine"]);
    expect(storeOver(files, keys).get().active.voiceover).toBe("openai-tts");
    expect(copies).toEqual([["model-custom-mine", "openai"]]);
  });

  // The custom profile's key served voiceover only while it was the selected
  // transcription model.
  it("leaves voiceover at None for an inactive custom profile's key or another provider's", () => {
    const files = earlier({ speech: "whisper-base" }, [{ id: "custom-mine", name: "Mine", family: "speech", backend: "openai", custom: true }]);
    const { keys, copies } = keyring(["model-custom-mine", "elevenlabs", "speech_endpoint"]);
    expect(storeOver(files, keys).get().active.voiceover).toBeNull();
    expect(copies).toEqual([]);
    expect(savedVoiceover(files)).toBeNull();
  });

  it("runs once: a saved None stays None after a key appears", () => {
    const files = earlier({ speech: null });
    const ring = keyring([]);
    expect(storeOver(files, ring.keys).get().active.voiceover).toBeNull();
    ring.held.add("openai");
    expect(storeOver(files, ring.keys).get().active.voiceover).toBeNull();
  });

  it("runs once: a saved selection survives the key leaving", () => {
    const files = earlier({ speech: null });
    const ring = keyring(["openai"]);
    expect(storeOver(files, ring.keys).get().active.voiceover).toBe("openai-tts");
    ring.held.clear();
    expect(storeOver(files, ring.keys).get().active.voiceover).toBe("openai-tts");
  });

  it("gives settings migrated from the legacy stores the same rule", () => {
    const legacy = (keys: StoredKeys) => migrateModelSettings({ speech: { preferred_engine: "whisper_cpp", local: {} }, vlm: VLM_CONFIG_DEFAULTS,
      managedLocal: managed, exists: () => true, keys });
    expect(legacy(keyring(["openai"]).keys).active.voiceover).toBe("openai-tts");
    expect(legacy(keyring(["elevenlabs"]).keys).active.voiceover).toBeNull();
  });
});
