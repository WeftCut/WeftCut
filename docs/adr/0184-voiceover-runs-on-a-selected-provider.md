---
status: accepted
---

# Voiceover runs on a selected provider that declares its voices and limits

Date: 2026-12-16

Replaces the TTS part of ADR 0036 (the `DEFAULT_ORDER` fallback); its
transcription decisions stand.

## Context

Voiceover once took the first backend with a key, so a key saved for
transcription quietly chose the voice, and every layer assumed OpenAI
`tts-1`'s voices, cap and speed. Providers differ on each of those:

- ElevenLabs voices belong to the account (`GET /v2/voices`), under
  case-sensitive ids. Premade ids are being retired, so none can be built in.
- Speed is a per-model fact. `eleven_multilingual_v2` and `eleven_flash_v2_5`
  apply 0.7–1.2, `eleven_v3` accepted any value and ignored it, and
  [`eleven_v4`](https://elevenlabs.io/docs/overview/capabilities/text-to-speech/eleven-v4)
  has no speed control.
- The character cap is per model: 100 000 for `eleven_v4`, 40 000 for
  `eleven_flash_v2_5`, 10 000 for `eleven_multilingual_v2`.
- API keys are scoped, so only a real inference proves a key works.
- Many hosted and self-hosted services speak OpenAI's `/v1/audio/speech`. That
  API has no standard way to list a model's voices or its cap.
- Scribe takes files of hours and transcribes them in 8-minute chunks, three
  in parallel. Without a language hint it writes Mandarin inside English
  speech as pinyin.

## Decision

- **Voiceover is its own model family** under the ADR 0064 rules: a profile is
  active only after a minimal inference, None is the fresh-install default,
  nothing falls back. With none selected `synthesize_speech` fails naming
  Settings → Voiceover. A key saved for transcription never selects one.
- **A provider declares its facts**: model, voices, per-request character cap
  and output format. The Voiceover dialog and `list_voices` read them; no layer
  above the provider keeps a voice list or a limit. `synthesize_speech { voice }`
  is a string kept as given, never case-folded.
- **Built-ins are OpenAI (`tts-1`) and ElevenLabs**, whose model is a field of
  the profile: `eleven_v4` (default), `eleven_multilingual_v2` or
  `eleven_flash_v2_5`. Native keeps each one's cap and refuses any other id.
  Another model stays on the built-in profile but is verified before it runs;
  a failure keeps the previous one. Verification speaks one short word, after
  listing the account's voices: the two are separate key permissions.
- **An OpenAI-compatible endpoint is declared by its user**: full URL, model,
  one or more voice ids, character cap (4096 unless changed) and an optional
  key. `list_voices` returns the voices entered, the first being the default;
  any other is refused before anything is sent.
- **An endpoint's URL and model are its identity** (ADR 0064). Changing them or
  the voices verifies again, with one short word in the first voice; the other
  voices are first tried when used.
- **Endpoints return MP3.** Verification and synthesis refuse other audio: the
  cache file's extension is chosen before the audio exists.
- **Voiceover has no speed**, for any provider. A setting would silently do
  nothing on some models, and `retime_layers` changes the placed clip's pace
  with its pitch kept. A `speed` from an agent is refused, pointing there.
- **The cache key covers provider, model, voice id, output format and text**,
  and an endpoint's URL, so one model name on two servers never shares audio.
- **One key per built-in provider, shared by its features**; each profile
  verifies on its own. An endpoint's key belongs to its profile alone: a key
  typed for one server is never sent to another.
- **Migration, once**: settings from before the selection existed gain OpenAI
  when voiceover worked for them, by a key under `openai` or under the active
  cloud transcription profile's tag (then copied to `openai`).
- **ElevenLabs Scribe** is a transcription backend with exact word timing. It
  is sent the clip's language when known. Punctuation joins the word before
  it, so a mark never becomes a timed word spanning a pause.
- **The transcription split is per backend**: 10-minute pieces for OpenAI and
  endpoints (upload caps), 24 for ElevenLabs (one parallel pass of three
  chunks). Pieces bound what one failed request loses.

## Consequences

- A service that speaks OpenAI's speech API needs no code. One with its own API
  is a backend, its facts and a profile; the dialog and MCP tools need no change.
- An endpoint's user looks up voice ids and the cap themselves; a wrong cap
  surfaces as the server's own error. Models without MP3 output cannot be used.
- An agent calls `list_voices` before choosing a voice.
- Verification spends a few characters of the provider's quota.

Rejected: a default-order fallback (a key chose the engine); speed only where
the model honours it (a control that comes and goes, for what a retime does
everywhere); one picker entry per ElevenLabs model (one provider and key listed
several times); a free-text ElevenLabs model (its cap would be unknown, where an
endpoint's user enters one); a built-in default ElevenLabs voice (ids are
per-account and expire); passing an endpoint voice that was not entered (an
agent's guess would cost a request); sending a whole long clip to Scribe (one
timeout loses all of it).
