# dsh-watch-video

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) plugin that gives agents a `watch_video_file` tool: instead of an agent awkwardly scraping a video into standalone screenshots with shell tools, one call **watches** it — sampled frames arrive as native image blocks the running vision model sees directly, and the audio track is transcribed **locally** into timestamped text.

## What the tool returns

- **Metadata** — duration, resolution, fps, video/audio codecs.
- **Frames** — evenly spaced (or explicit timestamps via `at`, or a fixed `interval_seconds`), each downscaled to a configurable width and returned as a real `{type:'image'}` content block with a `[frame m:ss @ Ns]` label. The model *sees* them — this is what "watching" means for a vision model.
- **Audio** — decoded with ffmpeg and transcribed on-device by [SenseVoice](https://github.com/FunAudioLLM/SenseVoice) (sherpa-onnx + Silero VAD). No cloud, no network call, nothing leaves the machine. Segments come back with start/end timestamps so they line up with the frames.

## Why not send the video file itself?

Because today's harness wire only transports `text` + `image` content parts to providers (unknown block types are dropped at request assembly), and video-capable *checkpoints* are usually served by image-only *servers*. Frames-as-images is the honest, portable ingestion path: it works with any vision-capable route. When a route gains a native video channel, this plugin's `render()` is the single place to emit it.

## Requirements

- `ffmpeg` + `ffprobe` on `PATH`.
- **For audio transcription (optional):**
  - The SenseVoice + Silero VAD ONNX models, which DSH's own dictation feature already downloads to `~/.dsh/speech-to-text/sensevoice/` — if you have used dictation once, audio just works.
  - A `sherpa-onnx-node` runtime: either `npm install` in this directory (platform binary comes via the `sherpa-onnx-node` dependency), or on DSH desktop installs the plugin falls back to the copy bundled inside the app automatically.
- Vision-capable model route for the frames (any `input: [text, image]` model). Audio-less videos and missing-model situations degrade gracefully: you still get frames plus a note.

## Install

From the plugin manager inside DSH: install bundle → specify this repo (`github:Archmonger/dsh-watch-video` or a local clone path).

Or manually:

```sh
git clone https://github.com/Archmonger/dsh-watch-video.git
cd dsh-watch-video && npm install   # optional; see fallbacks above
# add to your profile's cordis.patch.yml:
```

```yaml
- insert:
    - id: watch-video
      name: dsh-watch-video
      config:
        language: auto        # SenseVoice hint: auto|zh|en|yue|ja|ko
        maxFrames: 16         # hard cap per call (tool arg can go to 32)
        frameWidth: 1024      # longest-edge px for sampled frames
        maxAudioSeconds: 300  # transcription budget per call
        # transcribeAudio: false   # global opt-out of ASR (default on)
        # modelDirectory: ...      # override model.int8.onnx dir
        # vadModelPath: ...        # override silero_vad.onnx
        # dataRoot: ...            # default ~/.dsh/speech-to-text/sensevoice
        # ffmpegPath / ffprobePath # override binaries
```

Restart the harness, open a **new session** (tool sets snapshot at session start), and:

```
watch_video_file path=/path/to/clip.mp4 max_frames=8
```

## Tool reference

| Param | Type | Default | Meaning |
|---|---|---|---|
| `path` | string | — (required) | video file, absolute or workspace-relative |
| `at` | string | — | explicit timestamps, `"0,12.5,58"` seconds |
| `interval_seconds` | number | — | fixed sampling interval |
| `max_frames` | number | 16 | 1–32 |
| `frame_width` | number | 1024 | longest edge, 256–1920 px |
| `transcribe` | boolean | config default | force audio transcription on/off for this call |

Files sampled with no `at`/`interval_seconds` use evenly spaced mid-interval timestamps.

## Development

- `watch-core.js` — pure pipeline (probe / sample / grab / audio decode / ASR), no harness imports, unit-testable standalone.
- `index.js` — plugin entry: `defineTool` registration gated on the host `attachments` service; `render()` maps the JSON result to the text+image content blocks.
- `vendor/sherpa-onnx-node/` — Apache-2.0 JS wrapper vendored from [sherpa-onnx](https://github.com/csukuangfj/sherpa-onnx) v1.13.8 (see `NOTICE`); it is a *fallback loader*, the native binary is resolved from npm, the vendored sibling symlink (gitignored, host-specific), or the DSH app bundle.

## License

MIT — see `LICENSE`. Vendored sherpa-onnx-node wrapper remains Apache-2.0 (`NOTICE`).
