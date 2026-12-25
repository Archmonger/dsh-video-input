# dsh-video-input

[![npm version](https://img.shields.io/npm/v/dsh-video-input.svg)](https://www.npmjs.com/package/dsh-video-input)
[![license](https://img.shields.io/npm/l/dsh-video-input.svg)](LICENSE)

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) plugin that gives agents a `watch_video` tool: one call **watches** a video — from a local file or an http(s) URL — either the whole file is piped to a model route that genuinely supports native video input, or sampled frames arrive as image blocks the running vision model sees directly. Audio is transcribed **locally** into timestamped text in both modes (video-mode routes sample frames only and cannot hear the audio track, so the transcript is how spoken content reaches the model).

<p align="center">
  <img src="docs/model-picker.webp" alt="The model picker's &quot;Video Compatible Models&quot; group showing a video-capable model with its origin provider" width="379">
</p>

## Two modes, chosen automatically

The tool inspects the *active route* before doing anything:

- **video mode** — the route is the plugin's own provider (`video-compatible` by default) and its model advertises `input_modalities` containing `video`. The file is sent as a native video part (`fps` / `max_frames` control sampling). No frame extraction; the model ingests the video frames itself. Because the backend samples frames only and cannot hear the audio track, the audio is transcribed locally with SenseVoice and delivered as a timestamped text transcript alongside the video (disable per-call with `transcribe: false`, or globally with `transcribeAudio: false`).
- **frames mode** — every other route. Evenly spaced frames (or `at` / `interval_seconds`) are returned as real `{type:'image'}` blocks, and the audio track is decoded with ffmpeg and transcribed on-device by [SenseVoice](https://github.com/FunAudioLLM/SenseVoice).

Both modes return container metadata (duration, resolution, fps, codecs) and set `mode` in the result so the caller knows which path ran.

## How native video works (and why it needs a plugin provider)

The harness content pipeline has no video block type: `dsh-llm` transports `text` + `image` only, and the pi-ai adapter silently drops unknown blocks. So "piping a file" cannot ride on the existing routes. This plugin therefore registers **its own `LlmAdapter`** for a dedicated provider id and speaks the OpenAI-compatible chat-completions wire itself, mapping a custom `{type:'video', path}` block to a `video_url` part:

```json
{"role":"user","content":[
  {"type":"text","text":"[media attached by the tool result above]"},
  {"type":"video_url","video_url":{"url":"data:video/mp4;base64,...."},"fps":2,"max_frames":16}
]}
```

A backend cannot read this machine's files — OpenAI-compatible servers accept only `data:` and `http(s):` URLs (b-line rejects a local path with "unsupported media URL") — so the adapter reads a local video file and inlines it as a base64 `data:` URL, capped by `video.maxBytes` (default 512 MiB). For http(s) video URLs the tool first streams the file to a temp location (video mode) or hands the URL straight to ffmpeg (frames mode). A tool message cannot hold a video part, so the adapter emits the tool result as text and flushes pending media into a follow-up user message.

The provider id must not collide with a route `llm-pi-ai` already owns; the plugin registers `video-compatible` ("Video Compatible Models") by default, which then shows up in the model picker.

Two conveniences ride along with that route:

- **Thinking levels are inherited.** Each model's profile (context window, output cap, modalities) is resolved from its origin provider, and so is the origin's *reasoning* metadata — the list of thinking levels (efforts) the provider declares. A model picked through **Video Compatible Models** therefore offers the same thinking levels in the picker as it does on its origin provider, and the chosen level reaches the backend as `reasoning_effort`. A model whose upstream declares no reasoning offers none here, exactly as there.
- **The origin provider shows as a tag.** Every adopted model title is suffixed with the provider it came from, e.g. `Qwen4-35B-A3B (local-basalt)`; in the picker that suffix is rendered as its own tag beside the video tag — `Qwen4-35B-A3B [litellm-responses] [video]` — with the origin tag in gray and the video tag in blue. The tag is display-only: the suffix stays part of the catalog name, and sending to a model is unaffected by how it is labeled.

## Requirements

- DSH `>=0.2.0-0 <0.5.0-0` (declared via `engines.dsh`; verified against 0.2.x, 0.3.x and 0.4.0-alpha.1).
- `ffmpeg` + `ffprobe` on `PATH` (frames mode; also used for metadata).
- **For native video:** one or more OpenAI-compatible servers whose `/v1/models` advertises `architecture.input_modalities` including `video`. Their endpoints are auto-detected from the providers you configured in DSH; a `video.baseURL`/`video.origins` override is only needed for a server DSH does not know about (the built-in default is `http://127.0.0.1:8080/v1`). A server that omits the field entirely (litellm and plain llama.cpp builds do) is treated as text + image, not guessed as video-capable — tick the model in **Settings → Video Input** (with *Allow forcing video mode* on) or set `force: true` on its origin row.
- **For audio transcription (optional):**
  - The SenseVoice + Silero VAD ONNX models, which DSH's own dictation feature already downloads to `~/.dsh/speech-to-text/sensevoice/` — if you have used dictation once, audio just works.
  - A `sherpa-onnx-node` runtime: either `npm install` in this directory, or on DSH desktop installs the plugin falls back to the copy bundled inside the app automatically.

## Install

```sh
dsh plugin --profile web add dsh-video-input
```

Replace `web` with the profile you run (`desktop`, `cli`, …). Then restart the harness so the bundle and its client UI load.

From the plugin manager inside DSH: install bundle → specify this repo (`github:Archmonger/dsh-video-input` or a local clone path).

> **Linked installs:** `link:` installs (where the profile's `node_modules/<name>` is a symlink to a working copy) are supported. The plugin does not require `@deepseek-ai/dsh-tools` or `@deepseek-ai/dsh-llm` to resolve: it builds its tool definition and its `LlmAdapter` base locally, and uses the host classes only when they are importable. A working copy is therefore safe to edit in place — the host re-imports it on change.

Or manually:

```sh
git clone https://github.com/Archmonger/dsh-video-input.git
cd dsh-video-input && npm install   # optional; see fallbacks above
```

and add to your profile's `cordis.patch.yml`:

```yaml
- insert:
    - id: video-input
      name: dsh-video-input
      config:
        language: auto        # SenseVoice hint: auto|zh|en|yue|ja|ko
        maxFrames: 16         # frames-mode cap per call (tool arg can go to 32)
        fps: 1              # frames-mode sampling rate (1 frame/sec); video mode uses video.fps
        frameWidth: 1024      # longest-edge px for sampled frames
        maxAudioSeconds: 300  # transcription budget per call
        video:                # native video piping (omit or enabled:false to disable)
          enabled: true
          provider: video-compatible  # provider id registered by the plugin
          providerName: Video Compatible Models
          # No baseURL/origin: origins are auto-detected from the
          # OpenAI-compatible providers configured in DSH, and every model
          # title is suffixed with the provider it came from, e.g.
          # "Qwen4-35B-A3B (local-basalt)".
          maxTokens: 8192
          fps: 2                      # video sampling rate
          # maxFrames: 16             # video sampling cap (default: UNSET — the backend samples duration×fps itself)
          # apiKeyEnv: VIDEO_PROVIDER_API_KEY
          # maxBytes: 536870912         # largest file sent inline
          # Pin the endpoints explicitly instead of auto-detecting them:
          # baseURL: http://127.0.0.1:8080/v1
          # origin: local-basalt        # model titles become "Name (local-basalt)"
          # ...or aggregate several endpoints into this one picker group:
          # origins:
          #   - provider: local-basalt
          #     baseURL: http://127.0.0.1:8080/v1
          #   - provider: litellm
          #     baseURL: http://specter-nebula:4000/v1
          #     apiKeyEnv: LITELLM_API_KEY
          #     models: [Qwen4-35B-A3B]   # optional whitelist of backend ids
          #     force: false              # optional: keep every model on this row
          # forceModels: [local-basalt:Qwen4-35B-A3B]
          #   # per-model escape hatch; tick it in Settings → Video Input instead
        # transcribeAudio: false   # global opt-out of ASR
        # modelDirectory / vadModelPath / dataRoot / ffmpegPath / ffprobePath
```

**Origins are auto-detected.** For every provider configured in DSH with its
own `baseURL` (the `llm-pi-ai` providers in your profile, whether declared in
the plugin config or added as a provider row), the plugin reads that endpoint
and its API-key reference from the provider profile, resolving the key through
DSH's credential store (falling back to the environment). The route fetches
each endpoint's catalog, keeps the models that declare `video` (or the
per-model `forceModels` ticks), and suffixes every title with the provider it
came from — so two endpoints serving the same model id show up as
`Qwen4-35B-A3B (local-basalt)` and `Qwen4-35B-A3B (litellm)`. Selecting one
sends the call back to that endpoint. An endpoint that is down is skipped (and
not re-probed for 30 s); the catalog only fails when every endpoint fails. A
provider that keeps its models on a native API (no `baseURL`) is not probed.

**Adopted models inherit their core information from the upstream provider.**
When an origin carries a provider label (auto-detection always does), the
plugin asks DSH for the model info that provider already declares — the same
source the model card reads, including any values customized in the settings
menu — and merges it in: the context window, output cap, and input modalities
all come from the upstream profile, replacing the route's text+image guess.
The one thing the endpoint keeps a vote on is `video`: a backend that declares
it in `architecture` (or a `force: true` row) still carries video on top of
whatever the configured list says, because that declaration is what lets
native video through the gate. A model the upstream profile does not declare
simply keeps the backend's own report.

`video.baseURL` + `video.origin` and the `video.origins` list remain as
overrides: they take precedence over auto-detection, and `origin` is only a
label — it does not have to match a provider id elsewhere in the profile.

`video.force` is a permission gate, not a blanket switch: it *allows* marking
individual models as video-capable when their backend accepts video parts
without declaring the `video` modality. It never forces video on by itself.
`video.forceModels` holds the models you actually ticked — `<origin>:<backend
model id>` entries, the same keys the settings page writes. A ticked model only
counts while `video.force` is on (or its origin row sets `force: true`, an
explicit "every model on this endpoint serves video"), and it carries the
picker's video tag just like a declared model. The escape hatch only
affects models served by this plugin's own provider; other providers' adapters
never carry video parts.

Restart the harness (plugin modules are imported at boot; toggling the entry is not enough), open a **new session** (tool sets snapshot at session start), then either pick the `Video Compatible Models` provider in the model picker for native video, or stay on any vision route for frames:

```
watch_video path=/path/to/clip.mp4 max_frames=8
```

## Settings page

The plugin ships its own page, so the two knobs people flip at runtime do not
need a config edit and a restart. Open **Settings → Video Input**, or the same
page from the plugin's row in **Plugins**:

- **Video input → Allow forcing video mode** — the permission switch for the
  per-model toggles. While it is off, models whose backend does not declare
  `video` cannot be ticked; while it is on, you can mark the specific models
  that accept video parts despite their model card. It does not force video on
  by itself. It is the live form of `video.force`.
- **Video input → Models** — one toggle per model the configured origins
  advertise, including models the video filter currently hides. Ticking one
  (with forcing allowed) treats that model as video-capable, so it appears in
  **Video Compatible Models** and native video parts are sent to it. These are
  the live form of `video.forceModels`; models whose backend already declares
  `video` are marked *auto* and need no tick. The list is read from the plugin's own
  `/api/video-input/models` route, because the Host's model catalog only shows
  the already-filtered models of other adapters. **Refresh** in the region
  header re-reads the DSH settings store, so a provider configured (or removed)
  after the Host started appears (or disappears) without a restart — but only
  while the endpoints are auto-detected; a `video.baseURL`/`video.origins`
  pin in the patch wins over any rescan.
- **Video input → Hide video-compatible models on their origin provider** —
  on by default. A model that **Video Compatible Models** lists is removed from
  the group of the provider it was fetched from, so the picker shows it once. A
  provider whose every model would be hidden leaves the selector with them.
  This only changes what the picker displays: sending to a hidden model keeps
  working, and a session already on one is unaffected. It is the live form of
  `video.hideOnOrigin`.
- **Speech recognition → Transcribe audio** — the live form of
  `transcribeAudio`. Each call can still opt out with `transcribe=false`.
- **Speech recognition → models** — shows the SenseVoice readiness DSH uses
  for dictation and offers **Download models** when they are missing, with a
  source picker (Hugging Face or its mirror), byte progress, cancel and retry.
  The download is performed by the Host's speech service, not by this plugin,
  so it lands in the same `~/.dsh/speech-to-text/sensevoice` directory
  dictation uses: a download started here (or there) is joined, verified and
  never fetched twice. That is exactly the model directory `watch_video`
  reads, so once the card says *Models installed*, transcription works with no
  extra setup.

The speech card needs the voice-input deployment (the speech Remote); without
it the page still renders and the video section keeps working. The page is
plain JavaScript loaded by the shell's module table, so no client build step
is involved.

## Tool reference

| Param | Type | Default | Meaning |
|---|---|---|---|
| `path` | string | — (required) | video source: file (absolute or workspace-relative) or http(s) URL |
| `at` | string | — | explicit timestamps, `"0,12.5,58"` seconds (frames mode) |
| `interval_seconds` | number | — | fixed sampling interval (frames mode) |
| `max_frames` | number | 16 (frames) / unset (video) | 1–32 in frames mode; in video mode unset by default so the backend samples duration×fps itself, 1–128 when set |
| `frame_width` | number | 1024 | longest edge, 256–1920 px (frames mode) |
| `fps` | number | 1 (frames) / 2 (video) | frames-mode sampling rate (0.1–60); video-mode sampling rate (0.1–10) |
| `transcribe` | boolean | on in both modes | force/suppress audio transcription for this call |

Files sampled with no `at`/`interval_seconds` use evenly spaced mid-interval timestamps; in frames mode an `fps` (default 1) sets the spacing, capped by `max_frames`.

## Development

- `watch-core.js` — pure pipeline (probe / sample / grab / audio decode / ASR), no harness imports, unit-testable standalone.
- `video-adapter.js` — a complete `LlmAdapter` (listModels / resolveModel / prepareCall / stream) for the video-capable provider: SSE chat-completions parser, reasoning + tool-call mapping, image data URLs, video `video_url` parts, usage/finish emission. Dependencies are injected so it runs outside Electron.
- `index.js` — plugin entry: registers the adapter (gated on the `llm` service) plus the tool (gated on `attachments`), and `render()` emits either frames or a `{type:'video'}` block depending on the route.
- `vendor/sherpa-onnx-node/` — Apache-2.0 JS wrapper vendored from [sherpa-onnx](https://github.com/csukuangfj/sherpa-onnx) v1.13.8 (see `NOTICE`).

## Listing permission / 收录声明

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。

This project authorizes [DSH Plugin](https://dsh-plugin.org/) to list this repository and display its plugin information on that site.

## License

MIT — see `LICENSE`. Vendored sherpa-onnx-node wrapper remains Apache-2.0 (`NOTICE`).
