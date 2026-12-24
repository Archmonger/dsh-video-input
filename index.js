// dsh-video-input — let harness agents "watch" video files with the model's own eyes.
//
// Design:
// - ffprobe reads metadata; ffmpeg samples evenly spaced frames as JPEG.
// - Each frame is stored via the host attachments service and rendered as a
//   native {type:'image'} content block, so the *running* vision-capable model
//   (e.g. Qwen-VL) sees the frames directly — the model "watches" the video.
// - Audio: the harness wire transports only text+image to providers, so audio
//   cannot be delivered natively. The plugin therefore decodes audio with
//   ffmpeg and transcribes it with the LOCAL SenseVoice runtime bundled inside
//   this plugin (sherpa-onnx + models already installed by DSH dictation; no
//   cloud, no other LLM). Set config.transcribeAudio=false to opt out.
//
// The harness model layer only transports text+image blocks to providers
// (dsh-llm-pi-ai userContent(): only "text" and "image" cases; unknown block
// types are dropped), so image blocks are the only way media reaches the eyes,
// and that is exactly what vision models are best at.

import fs from "node:fs";
import path from "node:path";
import {
  probe,
  sampleTimes,
  parseAt,
  scaleFilter,
  grabFrameWith,
  extractAudio,
  transcribeWav,
  defaultModelPaths,
  assertReadableFile,
  isUrl,
  downloadToTemp,
} from "./watch-core.js";
import { createVideoAdapter, hideOriginGroups, resolveOrigins } from "./video-adapter.js";

// Settings schema for the plugin's own page in the DSH settings menu.
//
// The Host only exposes a plugin's configuration to the browser when the
// plugin exports a real Schemastery `Config` (dsh-settings reads
// `entry.fiber.runtime.Config` and calls `toJSON()`), and it only accepts
// live edits of fields marked `.volatile()`. The vendored copy of Schemastery
// (plus its Cosmokit dependency) keeps this plugin installable without the
// host's node_modules being resolvable; a missing vendor directory degrades to
// "no settings page" instead of a broken plugin.
let Config;
try {
  const { default: Schema } = await import("./vendor/schemastery/index.mjs");
  Config = Schema.object({
    transcribeAudio: Schema.boolean()
      .default(true)
      .description(
        "Transcribe the video's audio locally with SenseVoice and give the model the transcript. " +
          "The harness cannot transport audio to a provider, so this is the only way the model hears the video.",
      )
      .volatile(),
    video: Schema.object({
      force: Schema.boolean()
        .default(false)
        .description(
          "Allow forcing video mode on models that do not report `video` compatibility. While this is off, " +
            "the per-model toggles are disabled for such models; while it is on, you can tick them so this route " +
            "treats them as video-capable. It does not force video on by itself.",
        )
        .volatile(),
      forceModels: Schema.array(Schema.string())
        .default([])
        .description(
          "Per-model escape hatch: `<origin>:<backend model id>` entries ticked in the settings page. A model " +
            "named here is treated as video-capable and appears in Video Compatible Models even when the backend " +
            "does not declare the `video` modality — provided `force` allows forcing.",
        )
        .volatile(),
      hideOnOrigin: Schema.boolean()
        .default(true)
        .description(
          "Keep the model picker tidy: a model that Video Compatible Models lists is also removed from the group " +
            "of the provider it was fetched from, so it appears once. A provider whose every model would be hidden " +
            "disappears from the picker with them. This only changes what the picker shows — sending a message to " +
            "a hidden model keeps working.",
        )
        .volatile(),
    }),
  });
} catch (error) {
  console.warn(`[video-input] settings schema unavailable: ${error?.message ?? error}`);
}
export { Config };

/** Read a config value that may be a live reference (volatile field) or a plain value. */
function live(value) {
  return value !== null && typeof value === "object" && typeof value.get === "function" ? value.get() : value;
}


// The host normally injects `@deepseek-ai/dsh-tools`, but a linked install does
// not always resolve that specifier. The registry-ready shape is simple enough
// to build locally: an object-rooted JSON Schema for arguments plus a wrapped
// execute. This keeps the plugin working whether or not the import resolves.
function parameterSpecToJsonSchema(parameters) {
  const properties = {};
  const required = [];
  for (const [name, spec] of Object.entries(parameters ?? {})) {
    const { required: isRequired, ...rest } = spec ?? {};
    properties[name] = { ...rest };
    if (isRequired) required.push(name);
  }
  const schema = { type: "object", properties };
  if (required.length > 0) schema.required = required;
  return schema;
}

function defineTool(options) {
  const parameters = parameterSpecToJsonSchema(options.parameters);
  const renderOutput = options.output?.render;
  const tool = {
    name: options.name,
    description: options.description,
    parameters,
    output: {
      schema: options.output?.schema ?? {},
      render(args, value) {
        return typeof renderOutput === "function" ? renderOutput(args, value) : [{ type: "text", text: String(value) }];
      },
    },
    execute: options.execute,
  };
  if (typeof options.presentCall === "function") tool.presentCall = (args) => options.presentCall(args);
  if (typeof options.presentResult === "function") tool.presentResult = (args, value) => options.presentResult(args, value);
  if (typeof options.isConcurrencySafe === "function") tool.isConcurrencySafe = (args) => options.isConcurrencySafe(args);
  return tool;
}

// The LLM seam is optional: without it the plugin still extracts frames, but no
// provider route can carry a whole video file to the model. The host classes are
// imported when resolvable; otherwise local equivalents stand in. A linked install
// often cannot resolve @deepseek-ai/dsh-llm, so the stub base must MIRROR the real
// LlmAdapter defaults: the host's registerAdapter() -> prepareRoutes() calls
// adapter.providerInfo()/providerRetryPolicy()/imageRequestPricing()/
// imageRequestTarget()/listModels()/resolveModel()/prepareCall()/stream(), and an
// empty stub would make every inherited method "not a function". When the real seam
// does resolve, the real base class is used and VideoAdapter overrides what it needs.
class LocalLlmAdapter {
  providerInfo(provider) {
    return { id: provider, name: provider };
  }
  providerRetryPolicy(_provider) {}
  imageRequestPricing(_provider, _model) {}
  imageRequestTarget(_provider, _model, image) {
    return { width: image?.width, height: image?.height, maxBytes: image?.bytes };
  }
  listModels(_provider) {
    return Promise.resolve([]);
  }
  resolveModel(provider, model, _signal) {
    return Promise.resolve({ provider, id: model, name: model });
  }
  async prepareCall(provider, model, signal) {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options) => this.stream(options),
    };
  }
  stream(_options) {
    return Promise.resolve()[Symbol.asyncIterator]();
  }
}

class LocalLlmError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "LlmError";
    this.code = code;
  }
}

let LlmAdapter = LocalLlmAdapter;
let LlmError = LocalLlmError;
let attributionHeaders = null;
try {
  const seam = await import("@deepseek-ai/dsh-llm");
  if (typeof seam.LlmAdapter === "function") LlmAdapter = seam.LlmAdapter;
  if (typeof seam.LlmError === "function") LlmError = seam.LlmError;
  if (typeof seam.attributionHeaders === "function") attributionHeaders = seam.attributionHeaders;
} catch {
  // Host without the llm seam import path: local equivalents above stand in.
}

const VIDEO_MEDIA_TYPES = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
};

function mediaTypeOf(file) {
  return VIDEO_MEDIA_TYPES[path.extname(file).toLowerCase()] ?? "video/mp4";
}

/** Resolve the provider/model route that is answering this session. */
function activeRoute(exec) {
  const routed = exec?.agent?.session?.requestHeader?.()?.config;
  return {
    provider: routed?.provider ?? exec?.agent?.options?.provider,
    model: routed?.model ?? exec?.agent?.options?.model,
  };
}

function guarded(fn) {
  try {
    fn();
  } catch (err) {
    console.error("[video-input] registration failed:", err?.message ?? err);
  }
}

// Minimal JPEG SOF dimension reader (ffmpeg mjpeg is baseline): returns {width,height} or null.
function jpegDims(buf) {
  if (!buf || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) { i++; continue; }
    const marker = buf[i + 1];
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
    const len = buf.readUInt16BE(i + 2);
    i += 2 + len;
  }
  return null;
}

const fmtT = (t) => {
  const s = Math.max(0, Math.floor(t));
  const m = Math.floor(s / 60);
  const sec = s % 60;
  return `${m}:${String(sec).padStart(2, "0")}`;
};

const OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    path: { type: "string" },
    durationSeconds: { type: "number" },
    width: { type: "number" },
    height: { type: "number" },
    fps: { type: "number" },
    videoCodec: { type: "string" },
    hasAudio: { type: "boolean" },
    audioCodec: { type: "string" },
    mode: { type: "string" },
    video: {
      type: "object",
      properties: {
        path: { type: "string" },
        mediaType: { type: "string" },
        bytes: { type: "number" },
        fps: { type: "number" },
        maxFrames: { type: "number" },
      },
      required: ["path", "mediaType"],
    },
    frames: {
      type: "array",
      items: {
        type: "object",
        properties: {
          timeSeconds: { type: "number" },
          attachmentId: { type: "string" },
          mediaType: { type: "string" },
          bytes: { type: "number" },
          width: { type: "number" },
          height: { type: "number" },
        },
        required: ["timeSeconds", "attachmentId", "mediaType", "bytes", "width", "height"],
      },
    },
    audioNote: { type: "string" },
    transcriptSeconds: { type: "number" },
    transcript: {
      type: "array",
      items: {
        type: "object",
        properties: {
          start: { type: "number" },
          end: { type: "number" },
          text: { type: "string" },
        },
        required: ["start", "end", "text"],
      },
    },
  },
  required: ["path", "durationSeconds", "frames"],
};

async function watchVideo(ctx, cfg, args, exec, getAdapter) {
  const attachments = ctx.get("attachments");
  if (!attachments) throw new Error("attachments service unavailable");

  const raw = String(args.path ?? "").trim();
  if (!raw) throw new Error("path is required");

  // Input is either a local file path or an http(s) URL. ffmpeg/ffprobe read
  // http(s) URLs directly (frames mode), but video mode needs a local file the
  // backend can read, so a URL is streamed to a temp file there instead.
  const url = isUrl(raw) ? raw : undefined;
  const file = url ?? (path.isAbsolute(raw) ? raw : path.resolve(process.cwd(), raw));
  if (!url) assertReadableFile(file);

  const meta = await probe(cfg.ffprobePath ?? "ffprobe", file, exec.signal);
  if (!meta.videoCodec && !meta.hasAudio) throw new Error(`no media streams found in ${file}`);

  // Native-video route: when the model answering this session declares `video`
  // input and the plugin's own provider is carrying the request, hand the whole
  // file to the model instead of sampling stills.
  const videoCfg = cfg.video ?? {};
  const videoProvider = videoCfg.provider ?? "video-compatible";
  const route = activeRoute(exec);
  let modelInfo;
  if (LlmAdapter !== null && route.provider && route.model) {
    const llm = ctx.get("llm");
    if (llm) {
      try {
        modelInfo = await llm.resolveModelInfo(route.provider, route.model, exec.signal);
      } catch (err) {
        modelInfo = undefined;
      }
    }
  }
  // `forceModels` is the escape hatch for when auto-detection fails: the model
  // IS video-capable but the backend didn't declare it in input_modalities. A
  // model counts only when the adapter says so — it was ticked in the settings
  // page AND `video.force` allows forcing (or its origin row sets `force`).
  // The enabled + provider checks above still apply, so this only forces video
  // on the plugin's own provider.
  const forceVideo =
    modelInfo !== undefined && getAdapter?.()?.acceptsVideo(modelInfo.id) === true;
  const videoCapable =
    videoCfg.enabled !== false &&
    LlmAdapter !== null &&
    route.provider === videoProvider &&
    (forceVideo || (Array.isArray(modelInfo?.inputModalities) && modelInfo.inputModalities.includes("video")));

  if (videoCapable) {
    const maxBytes = Number(videoCfg.maxBytes ?? 512 * 1024 * 1024);
    // Video mode needs a local file the backend can read. A local input is
    // already a path; a URL is streamed to a temp file here. The temp file is
    // deliberately NOT deleted on success: the backend reads it when the next
    // model request carries the video block. downloadToTemp sweeps stale files.
    let localPath;
    let sizeBytes;
    let videoMediaType;
    let videoReady = false;
    try {
      if (url) {
        const temp = await downloadToTemp(url, { signal: exec.signal, maxBytes });
        localPath = temp.path;
        sizeBytes = temp.bytes;
        videoMediaType = temp.mediaType ?? mediaTypeOf(temp.path);
      } else {
        localPath = file;
        sizeBytes = fs.statSync(file).size;
        videoMediaType = mediaTypeOf(file);
      }
      videoReady = sizeBytes <= maxBytes;
    } catch {
      // Download failed (network, or over maxBytes): fall through to frames mode.
      videoReady = false;
    }
    if (videoReady) {
      const fps = Math.min(Math.max(0.1, Number(args.fps ?? videoCfg.fps ?? 2)), 10);
      // max_frames stays UNSET by default: omit it and the backend samples
      // duration×fps itself (clamped to its own range), the fidelity-first
      // default. A caller can still cap it explicitly (args.max_frames or
      // video.maxFrames config).
      const mf = args.max_frames ?? videoCfg.maxFrames;
      const maxFrames = mf === undefined || mf === null ? undefined : Math.min(Math.max(1, Number(mf)), 128);
      const result = {
        path: file,
        durationSeconds: Math.round(meta.duration * 100) / 100,
        width: meta.width,
        height: meta.height,
        fps: meta.fps,
        videoCodec: meta.videoCodec,
        hasAudio: meta.hasAudio,
        mode: "video",
        video: {
          path: localPath,
          mediaType: videoMediaType,
          bytes: sizeBytes,
          fps,
          ...(maxFrames === undefined ? {} : { maxFrames }),
        },
        frames: [],
      };
      if (meta.hasAudio) {
        result.audioCodec = meta.audioCodec;
        const wantAsr = args.transcribe === true || (args.transcribe !== false && live(cfg.transcribeAudio) !== false);
        if (wantAsr) {
          try {
            const wav = await extractAudio(cfg.ffmpegPath ?? "ffmpeg", localPath, cfg.maxAudioSeconds ?? 300, exec.signal);
            const models = defaultModelPaths(cfg);
            if (models.model) {
              const asr = await transcribeWav(wav, {
                language: cfg.language ?? "auto",
                model: models.model,
                vadModel: models.vad,
                threads: cfg.asrThreads ?? 2,
              });
              result.transcript = asr.segments.map((s) => ({
                start: Math.round(s.start * 100) / 100,
                end: Math.round(s.end * 100) / 100,
                text: s.text,
              }));
              result.transcriptSeconds = asr.inferenceSeconds;
            } else {
              result.audioNote = "audio present; local ASR model not found under ~/.dsh/speech-to-text";
            }
          } catch (err) {
            result.audioNote = `audio present; transcription skipped: ${err?.message ?? err}`;
          }
        }
        if (!result.audioNote && !result.transcript) {
          result.audioNote =
            "audio track present but not transcribed (ASR disabled): the backend samples video frames only and cannot hear the audio track — pass transcribe=true to add a local ASR transcript";
        }
      } else {
        result.audioNote = "no audio track";
      }
      return result;
    }
  }

  const maxFrames = Math.min(Math.max(1, Number(args.max_frames ?? cfg.maxFrames ?? 16)), 32);
  const frameWidth = Math.min(Math.max(256, Number(args.frame_width ?? cfg.frameWidth ?? 1024)), 1920);

  let times;
  if (typeof args.at === "string" && args.at.trim().length > 0) {
    times = parseAt(args.at, meta.duration, maxFrames);
  } else if (args.interval_seconds != null) {
    const iv = Math.max(0.1, Number(args.interval_seconds));
    const n = Math.min(maxFrames, Math.max(1, Math.floor(meta.duration / iv)));
    times = sampleTimes(meta.duration, { maxFrames: n, intervalSeconds: iv });
  } else {
    // fps-based sampling: when fps is set (args or config) it takes precedence over
    // max_frames and samples one frame per 1/fps seconds, capped at maxFrames. The
    // frames-mode default is fps=1 (one frame per second); max_frames then only bounds
    // very long videos. Without fps, fall back to spreading maxFrames across the video.
    const fpsArg = args.fps ?? cfg.fps;
    if (fpsArg !== undefined && fpsArg !== null && Number.isFinite(Number(fpsArg)) && Number(fpsArg) > 0) {
      const fps = Math.min(Math.max(0.1, Number(fpsArg)), 60);
      const iv = 1 / fps;
      const n = Math.min(maxFrames, Math.max(1, Math.floor(meta.duration / iv)));
      times = sampleTimes(meta.duration, { maxFrames: n, intervalSeconds: iv });
    } else {
      times = sampleTimes(meta.duration, { maxFrames, intervalSeconds: Math.max(0.1, meta.duration / maxFrames) });
    }
  }

  const vf = scaleFilter(meta.width || frameWidth, meta.height || frameWidth, frameWidth);
  const frames = [];
  for (const t of times) {
    if (exec.signal?.aborted) break;
    try {
      const jpeg = await grabFrameWith(cfg.ffmpegPath ?? "ffmpeg", file, t, vf, exec.signal);
      if (!jpeg || jpeg.length < 1024) continue;
      const ref = await attachments.saveImage({
        data: jpeg,
        mediaType: "image/jpeg",
        name: `video-input-${Math.round(t * 100) / 100}.jpg`,
      });
      const dims = jpegDims(jpeg) ?? { width: meta.width, height: meta.height };
      frames.push({
        timeSeconds: Math.round(t * 100) / 100,
        attachmentId: ref.attachmentId,
        mediaType: ref.mediaType ?? "image/jpeg",
        bytes: ref.bytes ?? jpeg.length,
        width: ref.width ?? dims.width,
        height: ref.height ?? dims.height,
      });
    } catch (err) {
      if (exec.signal?.aborted) break;
      // A single bad seek should not kill the whole viewing.
      continue;
    }
  }
  if (frames.length === 0) throw new Error("ffmpeg produced no frames from this video");

  const result = {
    path: file,
    durationSeconds: Math.round(meta.duration * 100) / 100,
    width: meta.width,
    height: meta.height,
    fps: meta.fps,
    videoCodec: meta.videoCodec,
    hasAudio: meta.hasAudio,
    mode: "frames",
    frames,
  };

  if (meta.hasAudio) {
    result.audioCodec = meta.audioCodec;
    const wantAsr = args.transcribe === true || (args.transcribe !== false && live(cfg.transcribeAudio) !== false);
    if (wantAsr) {
      try {
        const wav = await extractAudio(cfg.ffmpegPath ?? "ffmpeg", file, cfg.maxAudioSeconds ?? 300, exec.signal);
        const models = defaultModelPaths(cfg);
        if (models.model) {
          const asr = await transcribeWav(wav, {
            language: cfg.language ?? "auto",
            model: models.model,
            vadModel: models.vad,
            threads: cfg.asrThreads ?? 2,
          });
          result.transcript = asr.segments.map((s) => ({
            start: Math.round(s.start * 100) / 100,
            end: Math.round(s.end * 100) / 100,
            text: s.text,
          }));
          result.transcriptSeconds = asr.inferenceSeconds;
        } else {
          result.audioNote = "audio present; local ASR model not found under ~/.dsh/speech-to-text (enable DSH dictation once, or set config.modelDirectory)";
        }
      } catch (err) {
        result.audioNote = `audio present; transcription skipped: ${err?.message ?? err}`;
      }
    }
    if (!result.audioNote && !result.transcript) {
      result.audioNote =
        "audio track present but not transcribed (ASR disabled): the harness transports only text+image to the model; pass transcribe=true to override";
    }
  } else {
    result.audioNote = "no audio track";
  }
  return result;
}

function render(_args, value) {
  const v = value;
  const parts = [];
  if (v.video) {
    const head =
      `WATCHED ${v.path}\n` +
      `duration=${fmtT(v.durationSeconds)} (${v.durationSeconds}s) ` +
      `${v.width ?? "?"}x${v.height ?? "?"} ${v.fps ? Math.round(v.fps * 100) / 100 + "fps " : ""}` +
      `${v.videoCodec ? v.videoCodec + " " : ""}| mode=video (whole file, ${Math.round((v.video.bytes ?? 0) / 1024)} KiB, ` +
      `fps=${v.video.fps ?? "?"}, max_frames=${v.video.maxFrames ?? "?"})` +
      (v.hasAudio ? ` | audio=${v.audioCodec ?? "yes"}` : " | audio=none");
    parts.push({ type: "text", text: head });
    parts.push({
      type: "video",
      path: v.video.path,
      mediaType: v.video.mediaType,
      ...v.video.fps === undefined ? {} : { fps: v.video.fps },
      ...v.video.maxFrames === undefined ? {} : { maxFrames: v.video.maxFrames },
    });
  } else {
    const head =
      `WATCHED ${v.path}\n` +
      `duration=${fmtT(v.durationSeconds)} (${v.durationSeconds}s) ` +
      `${v.width ?? "?"}x${v.height ?? "?"} ${v.fps ? Math.round(v.fps * 100) / 100 + "fps " : ""}` +
      `${v.videoCodec ? v.videoCodec + " " : ""}| frames=${v.frames.length}` +
      (v.hasAudio ? ` | audio=${v.audioCodec ?? "yes"}` : " | audio=none");
    parts.push({ type: "text", text: head });
    for (const f of v.frames) {
      parts.push({ type: "text", text: `[frame ${fmtT(f.timeSeconds)} @ ${f.timeSeconds}s — ${f.width}x${f.height} jpeg]` });
      parts.push({
        type: "image",
        attachment: {
          attachmentId: f.attachmentId,
          mediaType: f.mediaType,
          bytes: f.bytes,
          width: f.width,
          height: f.height,
        },
      });
    }
  }
  if (v.transcript?.length) {
    const lines = v.transcript.map((s) => `[${fmtT(s.start)}-${fmtT(s.end)}] ${s.text}`).join("\n");
    parts.push({ type: "text", text: `AUDIO TRANSCRIPT (local ASR):\n${lines}` });
  } else if (v.audioNote) {
    parts.push({ type: "text", text: `AUDIO: ${v.audioNote}` });
  }
  return parts;
}

// The settings page needs the raw per-origin model lists (every model an origin
// advertises, including ones the video filter hides) so it can offer one
// force-video toggle per model. The Host's own model catalog is filtered and
// belongs to other adapters, so the plugin exposes its own route. Only a profile
// that serves the web page — the connection service and a web server both —
// registers it; headless, tui and sdk deployments never do, and the settings
// page falls back to the catalog it can see.
const MODELS_PATH = "/api/video-input/models";

/**
 * Hide the models Video Compatible Models lists from the groups of the
 * providers they were fetched from, so the picker shows each model once.
 *
 * The picker reads `modelController.catalog()`, a Remote method that builds
 * the catalog from `llm.listModels` on every call. Wrapping that one method
 * keeps this display-only: `listModels` and `isModelInCatalog` stay untouched,
 * so a session already on a hidden model still sends, and a model the person
 * hides can still be selected by id. The wrapper re-reads the live
 * `hideOnOrigin` field, so the settings toggle applies on the next refresh
 * without a restart, and it restores the original method when the plugin is
 * disposed.
 */
export function installCatalogHiding(ctx, getAdapter, config, providerId) {
  const controller = ctx.get("modelController");
  if (controller === undefined || typeof controller.catalog !== "function") return;
  const original = controller.catalog;
  controller.catalog = async function catalogWithoutHiddenOriginModels(...args) {
    const catalog = await original.apply(this, args);
    if (live(config.hideOnOrigin) === false) return catalog;
    const adapter = getAdapter();
    if (!adapter || typeof adapter.hiddenOriginModelIds !== "function") return catalog;
    let hidden;
    try {
      hidden = await adapter.hiddenOriginModelIds();
    } catch {
      return catalog;
    }
    hidden.delete(providerId);
    if (hidden.size === 0) return catalog;
    const groups = hideOriginGroups(catalog?.groups, hidden);
    if (groups === undefined) return catalog;
    return { ...catalog, groups, routableProviders: groups.map((group) => group.id) };
  };
  ctx.on?.("dispose", () => {
    controller.catalog = original;
  });
}

/** True when the request carries the settings page's Refresh flag. */
function wantsRescan(request) {
  const url = typeof request?.url === "string" ? request.url : "";
  const query = url.includes("?") ? url.slice(url.indexOf("?") + 1) : "";
  if (query === "") return false;
  try {
    return new URLSearchParams(query).get("refresh") === "1";
  } catch {
    return false;
  }
}

function registerModelsRoute(ctx, getAdapter, getRescan) {
  if (typeof ctx.inject !== "function") return;
  try {
    ctx.inject(["connection", "webServer"], (c) => {
      guarded(() =>
        c.connection.fetch.register({
          path: MODELS_PATH,
          methods: ["GET"],
          requestBody: "buffered",
          fetch: async (request) => {
            const adapter = getAdapter();
            if (!adapter || typeof adapter.describeOrigins !== "function") {
              return Response.json(
                { ok: false, error: "the Video Compatible Models provider is not active" },
                { status: 503, headers: { "cache-control": "no-store" } },
              );
            }
            // The settings page's Refresh button asks for a rescan: re-read
            // the DSH settings store, let the adapter adopt the fresh origin
            // list, and answer with the model lists that scan produced.
            // Without the flag the cached catalog is served, so ordinary page
            // loads stay cheap. An explicit `origins`/`baseURL` config leaves
            // getRescan undefined — a rescan must not override the user's own
            // list.
            const rescan = typeof getRescan === "function" ? getRescan() : undefined;
            if (typeof rescan === "function" && wantsRescan(request)) {
              try {
                const outcome = rescan();
                const changes = [];
                if (outcome !== null && typeof outcome === "object") {
                  if (Array.isArray(outcome.added) && outcome.added.length > 0) changes.push(`added ${outcome.added.join(", ")}`);
                  if (Array.isArray(outcome.removed) && outcome.removed.length > 0) changes.push(`removed ${outcome.removed.join(", ")}`);
                }
                console.log(`[video-input] settings-store rescan: ${changes.length > 0 ? changes.join("; ") : "no endpoint changes"}`);
              } catch (error) {
                console.warn(`[video-input] settings-store rescan failed: ${String(error?.message ?? error)}`);
              }
            }
            try {
              return Response.json(
                { ok: true, value: await adapter.describeOrigins() },
                { headers: { "cache-control": "no-store" } },
              );
            } catch (error) {
              return Response.json(
                { ok: false, error: String(error?.message ?? error) },
                { status: 502, headers: { "cache-control": "no-store" } },
              );
            }
          },
        }),
      );
    });
  } catch {}
}

export const name = "video-input";

/**
 * Collect the OpenAI-compatible endpoints the user already configured inside
 * DSH, so the plugin needs no `baseURL`/`origins` in its own patch. Each
 * configurable provider row stores a profile; the settings service exposes the
 * volatile part of it (baseURL, apiKeyEnv, headers) through `describe()`, the
 * same way the Host reads provider credentials for its own model catalog.
 * @param ctx - the plugin context, read without injection so a composition
 * without settings simply falls back to the built-in endpoint.
 * @returns detected origins, deduplicated by endpoint, in provider order.
 */
function detectOrigins(ctx) {
  const settings = ctx.get("settings");
  const llm = ctx.get("llm");
  if (settings === undefined || typeof settings.describe !== "function") return [];
  if (llm === undefined || typeof llm.listConfigurableProviders !== "function") return [];
  let namespaces;
  try {
    namespaces = settings.describe({ redactSecrets: true });
  } catch (error) {
    console.warn(`[video-input] could not read provider settings: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
  if (!Array.isArray(namespaces)) return [];
  const origins = [];
  const seen = new Set();
  for (const provider of llm.listConfigurableProviders()) {
    if (provider.error !== undefined) continue;
    let profile = namespaces.find((entry) => entry.ns === provider.settingsNs)?.value;
    for (const key of provider.settingsPath ?? []) {
      profile = profile !== null && typeof profile === "object" ? Reflect.get(profile, key) : undefined;
    }
    if (profile === null || typeof profile !== "object") continue;
    const declared = Reflect.get(profile, "baseURL");
    // Only a profile that names its own endpoint is a candidate: a provider
    // that keeps its models on a native API (no baseURL) is not an
    // OpenAI-compatible server this route could stream video to, and probing
    // its default endpoint would send credentials somewhere the user never
    // pointed the plugin.
    if (typeof declared !== "string" || declared.trim().length === 0) continue;
    const baseURL = declared.trim();
    const endpoint = baseURL.replace(/\/+$/, "");
    if (seen.has(endpoint)) continue;
    seen.add(endpoint);
    const apiKeyEnv = Reflect.get(profile, "apiKeyEnv");
    const headers = Reflect.get(profile, "headers");
    origins.push({
      provider: provider.provider,
      baseURL,
      apiKeyEnv: typeof apiKeyEnv === "string" && apiKeyEnv.length > 0 ? apiKeyEnv : undefined,
      headers: headers !== null && typeof headers === "object" && !Array.isArray(headers) ? { ...headers } : undefined,
    });
  }
  return origins;
}

/**
 * Resolve one origin's credential reference the way the Host does: the mounted
 * credential store is authoritative, the launch environment is the fallback.
 * @param ctx - the plugin context.
 * @param ref - environment-variable-shaped credential reference.
 * @returns the secret value, or undefined while unconfigured.
 */
async function resolveApiKey(ctx, ref) {
  const credentials = ctx.get("credentials");
  if (credentials !== undefined && typeof credentials.resolve === "function") {
    const resolved = await credentials.resolve(ref);
    return typeof resolved?.value === "string" ? resolved.value : undefined;
  }
  return process.env[ref];
}

/**
 * The core metadata (context window, output cap, input modalities) that one
 * model of an upstream DSH provider declares, so a model adopted into the
 * video route can inherit what the host already knows about it on its origin
 * route. The host's own resolution is the only source: it reads the provider
 * profile the same way the model card does.
 * @param ctx - the plugin context.
 * @param selfProvider - this route's own provider id; resolving it would
 * recurse into the catalog being built, so it is never asked about itself.
 * @param provider - the upstream provider id the origin label carries.
 * @param model - the model id the origin backend advertised.
 * @returns the resolved model info, or undefined when nothing can answer —
 * an undeclared model or an unavailable service simply inherits nothing.
 */
async function resolveUpstreamModel(ctx, selfProvider, provider, model) {
  if (typeof provider !== "string" || provider.length === 0 || provider === selfProvider) return undefined;
  const llm = ctx.get("llm");
  if (llm === undefined || typeof llm.resolveModelInfo !== "function") return undefined;
  try {
    return await llm.resolveModelInfo(provider, model);
  } catch {
    return undefined;
  }
}

// Named exports only: DSH's loader unwraps a module namespace to `default`
// when one exists, which would drop `Config` and the settings page with it.
// A namespace carrying `apply` + `Config` is the shape the loader keeps.
export function apply(ctx, config = {}) {
  const cfg = config ?? {};
  const videoCfg = cfg.video ?? {};
  const wantVideoProvider = videoCfg.enabled !== false && LlmAdapter !== null && LlmError !== null;
  const services = wantVideoProvider ? ["attachments", "llm"] : ["attachments"];
  let videoAdapter;
  // Set inside the injected scope below: the settings page's Refresh thunk,
  // defined only while origins come from detection (see registerModelsRoute).
  let rescanOrigins;

  const toolDescription =
    "Watch a video with your own eyes. Pass a local file path or an http(s) URL. When the active model route declares `video` input and the plugin's Video Compatible Models provider is carrying the request, the whole video is sent to you as a native video part (fps/max_frames control sampling) — no frame extraction; audio is transcribed locally with SenseVoice (the backend samples video frames only and cannot hear the audio track, so the transcript is how spoken content reaches the model). On every other route the tool extracts evenly spaced frames (or explicit timestamps via `at`, or `interval_seconds` spacing) and returns them as images you see directly, and transcribes audio with the local on-device SenseVoice engine. Use this instead of reading a video as isolated screenshots from another tool — it is the intended way to view video content. max_frames default 16 in frames mode (cap 32) and unset in video mode (the backend samples duration×fps itself, cap 128); fps default 1 in frames mode, 2 in video mode; frame_width default 1024.";

  if (typeof ctx.inject === "function") {
    ctx.inject(services, (ictx) => {
      if (wantVideoProvider) {
        guarded(() => {
          // Origin precedence: an explicit `origins` list, then an explicit
          // single `baseURL`, then the endpoints the user configured inside
          // DSH, then the built-in default the adapter falls back to. Detection
          // runs here, after `llm` is mounted, so the provider registry is
          // populated by the time it is read.
          const explicitOrigins = Array.isArray(videoCfg.origins) && videoCfg.origins.length > 0;
          const explicitBaseURL = typeof videoCfg.baseURL === "string" && videoCfg.baseURL.trim().length > 0;
          let adapterConfig = videoCfg;
          let originSource = explicitOrigins ? "configured origins" : explicitBaseURL ? "configured endpoint" : "built-in default";
          if (!explicitOrigins && !explicitBaseURL) {
            const detected = detectOrigins(ctx);
            if (detected.length > 0) {
              adapterConfig = { ...videoCfg, origins: detected };
              originSource = "detected providers";
            }
            // The settings page's Refresh button re-reads the DSH settings
            // store at runtime. Only meaningful while origins come from
            // detection; an explicit list is the user's own configuration.
            rescanOrigins = () => {
              const fresh = detectOrigins(ctx);
              const current = videoAdapter;
              if (!current || typeof current.adoptDetectedOrigins !== "function") return null;
              // Detection can come back empty (no configured provider, or the
              // provider registry has nothing to share yet). Fall back to the
              // default endpoint a fresh start would route through instead of
              // letting the scan delete every origin.
              return current.adoptDetectedOrigins(fresh, resolveOrigins(videoCfg));
            };
          }
          const providerId = videoCfg.provider ?? "video-compatible";
          const adapter = createVideoAdapter({
            LlmAdapter,
            LlmError,
            attributionHeaders,
            getAttachments: () => ictx.get("attachments"),
            resolveApiKey: (origin, ref) => resolveApiKey(ctx, ref),
            // Adopted models inherit their core information from the upstream
            // provider the origin label names (see resolveUpstreamModel below).
            resolveUpstreamModel: (provider, model) => resolveUpstreamModel(ctx, providerId, provider, model),
            config: adapterConfig,
          });
          videoAdapter = adapter;
          ictx.llm.registerAdapter([providerId], adapter);
          // The catalog Remote may mount after this plugin: wait for the
          // service instead of reading it once, and let the injected scope own
          // the wrapper so it is restored when the plugin unloads.
          if (typeof ictx.inject === "function") {
            guarded(() => ictx.inject(["modelController"], (mctx) => installCatalogHiding(mctx, () => videoAdapter, videoCfg, providerId)));
          } else {
            guarded(() => installCatalogHiding(ictx, () => videoAdapter, videoCfg, providerId));
          }
          const originCount = Array.isArray(adapterConfig.origins) && adapterConfig.origins.length > 0 ? adapterConfig.origins.length : 1;
          console.log(`[video-input] registered LLM provider "${providerId}" (${videoCfg.providerName ?? "Video Compatible Models"}) across ${originCount} origin${originCount === 1 ? "" : "s"} (${originSource})`);
        });
        registerModelsRoute(ctx, () => videoAdapter, () => rescanOrigins);
      }
      // Register on the outer ctx (which has `tools` from apply.inject), not on
      // ictx — ictx is a child fiber with only ["attachments","llm"] injected,
      // so ictx.tools would throw "cannot get property 'tools' without inject".
      guarded(() =>
        ctx.tools.register(
          defineTool({
            name: "watch_video",
            description: toolDescription,
            parameters: {
              path: { type: "string", required: true, description: "Video source: a local file path (absolute, or relative to the workspace) or an http(s) URL. Any container ffmpeg can read (mp4, webm, mkv, mov, avi, ...)." },
              at: { type: "string", description: 'Optional explicit timestamps, comma separated seconds, e.g. "0,12.5,58".' },
              interval_seconds: { type: "number", description: "Optional fixed sampling interval in seconds." },
              max_frames: { type: "number", description: "Max frames to return (1-32 frames mode; 1-128 video mode). Default: 16 in frames mode; UNSET in video mode so the backend samples duration×fps itself." },
              frame_width: { type: "number", description: "Longest-edge frame width px (256-1920, default 1024)." },
              fps: { type: "number", description: "Sampling rate in frames per second. Frames mode: 0.1-60, default 1. Video mode: 0.1-10, default 2." },
              transcribe: { type: "boolean", description: "Override audio transcription. Default: on in both modes (the backend samples video frames only and cannot hear audio, so the local ASR transcript is the only way spoken content reaches the model)." },
            },
            output: {
              schema: OUTPUT_SCHEMA,
              render,
            },
            presentCall: (args) => ({
              card: "generic",
              title: `Watch video ${String(args.path ?? "").split("/").pop()}`,
              kind: "read",
              locations: [{ path: String(args.path ?? "") }],
            }),
            execute: (args, exec) => watchVideo(ictx, cfg, args, exec, () => videoAdapter),
          }),
        ),
      );
    });
  } else {
    // No injection seam: try a direct register against a tools-aware ctx.
    guarded(() =>
      ctx.tools?.register(
        defineTool({
          name: "watch_video",
          description:
            "Watch a video via frame extraction rendered as images the model sees directly. Parameters: path (required; file path or http(s) URL), at, interval_seconds, max_frames, frame_width, fps.",
          parameters: {
            path: { type: "string", required: true, description: "Video source: local file path or http(s) URL." },
            at: { type: "string", description: "Explicit timestamps, comma separated seconds." },
            interval_seconds: { type: "number", description: "Fixed sampling interval." },
            max_frames: { type: "number", description: "Max frames (1-32; default 16)." },
            frame_width: { type: "number", description: "Longest-edge width px." },
            fps: { type: "number", description: "Sampling rate in frames per second (0.1-60; default 1)." },
          },
          output: { schema: OUTPUT_SCHEMA, render },
          execute: (args, exec) => watchVideo(ctx, cfg, args, exec),
        }),
      ),
    );
  }
}

// cordis resolves a plugin's injection requirements from the module namespace's
// `inject` export (Inject.resolve(plugin.inject) in the registry). A property set
// on `apply` is NOT read, so the fiber came up with an empty inject map and every
// `ctx.tools` access threw "cannot get property 'tools' without inject" — which
// guarded() swallowed, so watch_video never registered. Declare it as a named
// export (the shape working plugins such as dsh-mnemon use) and mirror it onto
// `apply` for anything that reads it there.
export const inject = ["tools"];
apply.inject = inject;
