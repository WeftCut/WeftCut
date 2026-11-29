import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ENDPOINT_CONCURRENCY_MAX, ENDPOINT_CONCURRENCY_MIN, ENDPOINT_FRAMES_PER_REQUEST_MAX, ENDPOINT_FRAMES_PER_REQUEST_MIN, ENDPOINT_TIMEOUT_MAX_S, ENDPOINT_TIMEOUT_MIN_S, isCloudBackend, voiceoverModels, type ModelBackend, type ModelEndpoint, type ModelLocalConfig, type ModelOperation, type ModelUseRequest, type ModelView } from "../../shared/inference-models";
import { modelsInstallComponents } from "../ipc";
import { open as openFileDialog } from "@/bridge/dialog";
import { Button } from "@/components/ui/button";
import { AppInput } from "../components/AppInput";
import { AppNumberField } from "../components/AppNumberField";
import { AppSelect } from "../components/AppSelect";

type Props = {
  model: ModelView; name: string; mode: "prepare" | "edit" | "new";
  backendOverride?: ModelBackend | undefined; operation: ModelOperation | undefined; submittingRequest: boolean;
  draft?: ModelUseRequest | undefined;
  onUse(request: ModelUseRequest): Promise<void>; onError(message: string): void; onCancel(): void;
};
const adapterNames: Record<ModelBackend, string> = {
  whisper_cpp: "Whisper · whisper.cpp", funasr: "FunASR · sherpa-onnx", openai: "OpenAI Whisper · whisper-1", elevenlabs: "ElevenLabs",
  qwen3_vl: "Qwen3-VL · llama-mtmd", minicpm_v: "MiniCPM-V · llama-mtmd", byo_endpoint: "OpenAI-compatible",
};
export function ModelEditor({ model, name: displayName, mode, backendOverride, operation, submittingRequest, onUse, onError, onCancel, draft }: Props) {
  const { t } = useTranslation();
  const isNew = mode === "new";
  const backend = backendOverride ?? model.backend;
  const [local, setLocal] = useState<ModelLocalConfig>(draft?.local ?? (isNew ? { binary: "", model: "" } : model.local ?? { binary: "", model: "" }));
  const [endpoint, setEndpoint] = useState<ModelEndpoint>(draft?.endpoint ?? (isNew ? { url: "", model: "" } : model.endpoint ?? { url: "", model: "" }));
  const [apiKey, setApiKey] = useState(draft?.apiKey ?? "");
  const [name, setName] = useState(draft?.name ?? (!isNew && model.custom ? model.name : ""));
  const ttsModels = voiceoverModels(model);
  const [ttsModel, setTtsModel] = useState(draft?.ttsModel ?? model.ttsModel ?? ttsModels[0]?.id ?? "");
  const [busyAction, setBusyAction] = useState(false);
  const busy = submittingRequest || busyAction || !!operation && operation.phase !== "error" && operation.phase !== "needs_components";
  const filesChanged = ["model", "tokens", "mmproj"].some(k => (local[k as keyof ModelLocalConfig] ?? "") !== (model.local?.[k as keyof ModelLocalConfig] ?? ""));
  const endpointChanged = endpoint.url !== (model.endpoint?.url ?? "") || endpoint.model !== (model.endpoint?.model ?? "");
  const newIdentity = isNew || !model.custom && (model.locality === "local" ? filesChanged : endpointChanged);
  const requiresName = newIdentity || model.custom || backend === "byo_endpoint";
  const localComplete = !!local.binary.trim() && !!local.model.trim() && (backend !== "funasr" || !!local.tokens?.trim()) && (model.family !== "vlm" || !!local.mmproj?.trim());
  const needsDownload = !newIdentity && model.locality === "local" && !model.installed && model.missingBytes > 0;
  // A managed model has no paths to show until its files are on disk, so blank
  // fields are where preparation starts rather than an incomplete configuration
  // — it fills them from the catalog. Naming your own files instead makes them
  // required, since nothing else will supply them.
  const awaitingFiles = !newIdentity && !model.custom && model.locality === "local" && !model.installed;
  // A transcription server usually serves the one model it loaded
  // (whisper-server ignores the field), so its model name is optional.
  const speechEndpoint = model.family === "speech" && backend === "byo_endpoint";
  const canSubmit = (!requiresName || !!name.trim()) && (model.locality === "local" ? localComplete || awaitingFiles : isCloudBackend(backend) ? !!apiKey.trim() || !isNew && model.hasKey : !!endpoint.url.trim() && (speechEndpoint || !!endpoint.model.trim()));
  const run = async (fn: () => Promise<void>) => {
    setBusyAction(true); onError("");
    try { await fn(); } catch (e) { onError(String(e)); }
    finally { setBusyAction(false); }
  };
  const submit = (saveOnly: boolean, restore = false) => void run(() => onUse({ id: model.id,
    ...(saveOnly ? { saveOnly: true } : {}), ...(restore ? { restore: true } : {
      ...(model.locality === "local" ? { local } : {}), ...(backend === "byo_endpoint" ? { endpoint } : {}),
      ...(ttsModels.length > 0 ? { ttsModel } : {}),
      ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}), ...(requiresName ? { name: name.trim() } : {}),
      ...(isNew ? { createCustom: true, backend } : {}),
    }),
  }));
  const pathField = (key: "binary" | "model" | "tokens" | "mmproj", label: string) => <div className="settings-key-input-row" key={key}>
    <span className="settings-slider-label">{label}</span>
    <AppInput value={local[key] ?? ""} ariaLabel={label} mono spellCheck={false} disabled={busy} onValueChange={value => setLocal(prev => ({ ...prev, [key]: value }))} />
    {/* The path already in the field seeds the picker, so Browse lands on the
        file it names instead of wherever the OS last left a dialog. A managed
        model has no path until its download completes, and an empty field
        leaves that starting point to the OS. */}
    <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(async () => {
      const current = (local[key] ?? "").trim();
      const picked = await openFileDialog({ title: label, ...(current ? { defaultPath: current } : {}) });
      if (typeof picked === "string") setLocal(prev => ({ ...prev, [key]: picked }));
    })}>{t("settings.speech_browse")}</Button>
  </div>;
  const fields = <>
    {model.locality === "local" ? <>
      <p className="settings-toggle-hint">{t(model.family === "vlm" ? "models.vision_local_hint" : backend === "funasr" ? "models.funasr_hint" : "models.whisper_hint")}</p>
      {pathField("binary", t("settings.speech_binary"))}
      {pathField("model", t("settings.speech_model"))}
      {backend === "funasr" && pathField("tokens", t("settings.speech_tokens"))}
      {model.family === "vlm" && pathField("mmproj", t("settings.vlm_mmproj"))}
      <div className="settings-key-input-row"><span className="settings-slider-label">{t("settings.speech_device")}</span>
        <AppInput value={local.device ?? ""} ariaLabel={t("settings.speech_device")} placeholder={t("models.device_auto")} disabled={busy}
          onValueChange={device => setLocal(prev => { const next = { ...prev }; if (device.trim()) next.device = device; else delete next.device; return next; })} />
      </div>
      {model.family === "speech" && <div className="settings-key-input-row"><span className="settings-slider-label">{t("settings.speech_threads")}</span>
        <AppNumberField value={local.threads ?? null} min={1} max={256} ariaLabel={t("settings.speech_threads")} disabled={busy}
          onValueChange={threads => setLocal(prev => { const next = { ...prev }; if (threads != null) next.threads = threads; else delete next.threads; return next; })}
          onClear={() => setLocal(prev => { const next = { ...prev }; delete next.threads; return next; })} />
      </div>}
    </> : <>
      {backend === "byo_endpoint" ? <>
        <div className="settings-key-input-row"><span className="settings-slider-label">{t("settings.vlm_endpoint_url")}</span>
          <AppInput value={endpoint.url} ariaLabel={t("settings.vlm_endpoint_url")} disabled={busy} placeholder={speechEndpoint ? "https://…/v1/audio/transcriptions" : "https://…/v1/chat/completions"} onValueChange={url => setEndpoint(prev => ({ ...prev, url }))} /></div>
        {speechEndpoint && <p className="settings-toggle-hint">{t("models.speech_endpoint_hint")}</p>}
        <div className="settings-key-input-row"><span className="settings-slider-label">{t("settings.vlm_endpoint_model")}</span>
          <AppInput value={endpoint.model} ariaLabel={t("settings.vlm_endpoint_model")} disabled={busy} {...(speechEndpoint ? { placeholder: t("models.model_optional") } : {})} onValueChange={model => setEndpoint(prev => ({ ...prev, model }))} /></div>
        {/* Saved with the endpoint but not part of its identity (the
            `endpointChanged` test above ignores it): a longer ceiling for the
            same server is the same model. Empty = automatic. */}
        <div className="settings-key-input-row"><span className="settings-slider-label">{t("models.endpoint_timeout")}</span>
          <AppNumberField value={endpoint.timeout_s ?? null} min={ENDPOINT_TIMEOUT_MIN_S} max={ENDPOINT_TIMEOUT_MAX_S} step={10} ariaLabel={t("models.endpoint_timeout")} disabled={busy}
            onValueChange={timeout => setEndpoint(prev => ({ ...prev, timeout_s: Math.round(timeout) }))}
            onClear={() => setEndpoint(prev => { const next = { ...prev }; delete next.timeout_s; return next; })} /></div>
        <p className="settings-toggle-hint">{t("models.endpoint_timeout_hint")}</p>
        {/* Vision only, and run tuning like the timeout: how a window's frames
            are batched into requests, never which frames are sampled. */}
        {!speechEndpoint && <>
          <div className="settings-key-input-row"><span className="settings-slider-label">{t("models.endpoint_frames_per_request")}</span>
            <AppNumberField value={endpoint.frames_per_request ?? null} min={ENDPOINT_FRAMES_PER_REQUEST_MIN} max={ENDPOINT_FRAMES_PER_REQUEST_MAX} step={1} ariaLabel={t("models.endpoint_frames_per_request")} disabled={busy}
              onValueChange={frames => setEndpoint(prev => ({ ...prev, frames_per_request: Math.round(frames) }))}
              onClear={() => setEndpoint(prev => { const next = { ...prev }; delete next.frames_per_request; return next; })} /></div>
          <div className="settings-key-input-row"><span className="settings-slider-label">{t("models.endpoint_concurrency")}</span>
            <AppNumberField value={endpoint.concurrency ?? null} min={ENDPOINT_CONCURRENCY_MIN} max={ENDPOINT_CONCURRENCY_MAX} step={1} ariaLabel={t("models.endpoint_concurrency")} disabled={busy}
              onValueChange={concurrency => setEndpoint(prev => ({ ...prev, concurrency: Math.round(concurrency) }))}
              onClear={() => setEndpoint(prev => { const next = { ...prev }; delete next.concurrency; return next; })} /></div>
          <p className="settings-toggle-hint">{t("models.endpoint_batching_hint")}</p>
        </>}
      </> : <>
        {ttsModels.length > 0 && <div className="settings-key-input-row"><span className="settings-slider-label">{t("models.voiceover_model")}</span>
          <AppSelect value={ttsModel} ariaLabel={t("models.voiceover_model")} disabled={busy}
            options={ttsModels.map(m => ({ value: m.id, label: m.label }))} onValueChange={setTtsModel} /></div>}
        <p className="settings-toggle-hint">{t(backend === "elevenlabs" ? "models.elevenlabs_hint" : model.family === "voiceover" ? "models.openai_voiceover_hint" : "models.openai_speech_hint")}</p>
      </>}
      <div className="settings-key-input-row"><span className="settings-slider-label">API Key</span>
        <AppInput type="password" value={apiKey} autoComplete="off" spellCheck={false} ariaLabel="API Key" disabled={busy}
          placeholder={t(!isNew && model.hasKey ? "settings.placeholder_set" : backend === "byo_endpoint" ? "models.key_optional" : "settings.placeholder_unset")} onValueChange={setApiKey} />
      </div>
      <p className="settings-toggle-hint">{t("models.online_notice")}</p>
    </>}
  </>;
  return <div className="settings-model-editor">
    <p className="settings-model-state">{isNew ? adapterNames[backend] : displayName}</p>
    {requiresName && <div className="settings-key-input-row"><span className="settings-slider-label">{t("models.name")}</span><AppInput value={name} ariaLabel={t("models.name")} disabled={busy} onValueChange={setName} /></div>}
    {needsDownload && <p className="settings-toggle-hint">{t("models.download_size", { size: `${(model.missingBytes / 1024 ** 3).toFixed(2)} GB` })}</p>}
    {!model.supported && !newIdentity && <p className="settings-toggle-hint">{t("models.unsupported")}</p>}
    {mode === "prepare" && model.locality === "local" && !model.custom ? <details className="settings-model-disclosure"><summary>{t("models.edit_model")}</summary><div className="settings-model-fields">{fields}</div></details> : <div className="settings-model-fields">{fields}</div>}
    {newIdentity && !isNew && <p className="settings-toggle-hint">{t("models.custom_identity")}</p>}
    {operation && <p className="settings-model-state" role="status">{t(`models.${operation.phase}`)}</p>}
    {operation?.progress !== undefined && <div className="progress-track" role="progressbar" aria-label={t("models.downloading")} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(operation.progress * 100)}><div className="progress-fill" style={{ width: `${operation.progress * 100}%` }} /></div>}
    {operation?.error && <p className="settings-test-err" role="alert">{operation.error}</p>}
    <div className="settings-model-actions">
      {operation?.phase === "needs_components" ? <Button size="sm" disabled={busyAction || submittingRequest} onClick={() => void run(() => modelsInstallComponents(model.id))}>{t("models.install_components")}</Button>
        : !busy && <>
          <Button size="sm" disabled={!canSubmit || !model.supported && !newIdentity} onClick={() => submit(operation?.phase === "error" && draft ? !!draft.saveOnly : mode === "edit")}>{t(operation?.phase === "error" ? "models.retry" : needsDownload ? mode === "edit" ? "models.download_save" : "models.download_use" : mode === "edit" ? "models.save" : newIdentity ? "models.add_use" : "models.configure_use")}</Button>
          {isNew && <Button size="sm" variant="outline" disabled={!canSubmit} onClick={() => submit(true)}>{t("models.add_only")}</Button>}
          {mode === "edit" && !model.custom && model.customized && <Button size="sm" variant="ghost" onClick={() => submit(true, true)}>{t("models.restore")}</Button>}
        </>}
      {/* Setting a model up is a switch the user has not committed to yet, so
          it can always be abandoned — before it starts as well as during it.
          The `edit` mode leaves it out: that editor belongs to the model
          already in use, and its own Edit button closes it. */}
      {(mode === "prepare" || operation) && <Button size="sm" variant="ghost" disabled={submittingRequest || busyAction} onClick={onCancel}>{t("models.cancel")}</Button>}
    </div>
  </div>;
}
