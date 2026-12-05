// dsh-watch-video — core pipeline: probe, frame sampling, audio decode, local ASR.
// Pure module: no dsh imports, so it can be unit-tested standalone.

import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);

// ---------------------------------------------------------------- spawning

/** Run a command, capture stdout (binary-safe), honour an AbortSignal. */
export function run(cmd, args, { input, signal, maxBufferBytes = 64 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"], signal });
    const out = [];
    let outSize = 0;
    const err = [];
    child.stdout.on("data", (d) => {
      outSize += d.length;
      if (outSize > maxBufferBytes) {
        child.kill("SIGKILL");
        reject(new Error(`${cmd} output exceeded ${maxBufferBytes} bytes`));
        return;
      }
      out.push(d);
    });
    child.stderr.on("data", (d) => { if (err.length < 64) err.push(d); });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(Buffer.concat(out));
      else reject(new Error(`${cmd} exited ${code}: ${Buffer.concat(err).toString("utf8").slice(-800)}`));
    });
    if (input !== undefined) child.stdin.end(input);
  });
}

// ---------------------------------------------------------------- probing

/** ffprobe JSON for one file: duration, video stream info, audio presence. */
export async function probe(ffprobe, file, signal) {
  const raw = await run(ffprobe, ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", file], { signal, maxBufferBytes: 4 << 20 });
  const info = JSON.parse(raw.toString("utf8"));
  const video = (info.streams ?? []).find((s) => s.codec_type === "video");
  const audio = (info.streams ?? []).find((s) => s.codec_type === "audio");
  const duration = Number(info.format?.duration ?? video?.duration ?? 0);
  if (!(duration > 0)) throw new Error(`cannot determine video duration for ${file}`);
  let fps = 0;
  const rate = String(video?.r_frame_rate ?? "0/1");
  if (rate.includes("/")) {
    const [n, d] = rate.split("/").map(Number);
    if (d > 0) fps = n / d;
  }
  return {
    duration,
    width: Number(video?.width ?? 0),
    height: Number(video?.height ?? 0),
    fps: Math.round(fps * 100) / 100,
    videoCodec: String(video?.codec_name ?? ""),
    hasAudio: audio !== undefined,
    audioCodec: String(audio?.codec_name ?? ""),
  };
}

// ---------------------------------------------------------------- frames

/**
 * Uniform sample times: one per interval, mid-interval. K frames over duration.
 * Returns ascending seconds, at least 1, at most maxFrames.
 */
export function sampleTimes(duration, { maxFrames = 16, intervalSeconds = 4 } = {}) {
  const k = Math.max(1, Math.min(Math.max(1, maxFrames), Math.max(1, Math.ceil(duration / Math.max(0.25, intervalSeconds)))));
  const step = duration / k;
  return Array.from({ length: k }, (_, i) => Math.min(duration, (i + 0.5) * step));
}

/** Parse a comma/space separated list of seconds into sorted unique clamped times. */
export function parseAt(at, duration, maxFrames) {
  const times = String(at)
    .split(/[,\s]+/)
    .map((part) => Number.parseFloat(part))
    .filter((n) => Number.isFinite(n) && n >= 0 && n < duration)
    .sort((a, b) => a - b);
  return [...new Set(times)].slice(0, maxFrames);
}

/** Downscale filter capping the longest edge at widthPx, keeping AR, even dims. */
export function scaleFilter(width, height, widthPx) {
  const w = Math.max(64, Math.min(4096, Math.trunc(widthPx)));
  return width >= height
    ? `scale='min(${w},iw)':-2`
    : `scale=-2:'min(${w},ih)'`;
}

/** One JPEG frame fast-seeked to tSeconds. */
export function grabFrame(ffmpeg, file, tSeconds, widthPx, signal) {
  return run(ffmpeg, [
    "-v", "error",
    "-ss", tSeconds.toFixed(3),
    "-i", file,
    "-frames:v", "1",
    "-vf", scaleFilter(0, 0, widthPx),
    "-q:v", "3",
    "-f", "image2pipe", "-vcodec", "mjpeg",
    "pipe:1",
  ], { signal });
}

// NOTE grabFrame cannot know the source AR from time alone; callers pass the
// probe-derived filter instead via grabFrameWith.

export function grabFrameWith(ffmpeg, file, tSeconds, vf, signal) {
  return run(ffmpeg, [
    "-v", "error",
    "-ss", tSeconds.toFixed(3),
    "-i", file,
    "-frames:v", "1",
    "-vf", vf,
    "-q:v", "3",
    "-f", "image2pipe", "-vcodec", "mjpeg",
    "pipe:1",
  ], { signal });
}

// ---------------------------------------------------------------- audio

/** Decode to 16 kHz mono s16le WAV, capped at maxSeconds. Empty Buffer when none. */
export function extractAudio(ffmpeg, file, maxSeconds, signal) {
  return run(ffmpeg, [
    "-v", "error",
    "-i", file,
    "-vn", "-map", "a:0",
    "-ac", "1", "-ar", "16000",
    "-t", String(maxSeconds),
    "-f", "wav",
    "pipe:1",
  ], { signal, maxBufferBytes: 40 * 1024 * 1024 });
}

// ---------------------------------------------------------------- ASR

const ASR_LANGUAGES = ["auto", "zh", "en", "yue", "ja", "ko"];
export { ASR_LANGUAGES };

let sherpaModule = null;
let sherpaTried = false;

/** Locate sherpa-onnx-node: env dir, vendored copy, normal resolution, DSH unpacked bundle. */
export function loadSherpa(envDir) {
  if (sherpaTried) return sherpaModule;
  sherpaTried = true;
  const candidates = [];
  if (envDir) candidates.push(envDir);
  // Vendored copy next to this plugin (wrapper + native sibling symlink).
  candidates.push(new URL("./vendor/sherpa-onnx-node/sherpa-onnx.js", import.meta.url).pathname);
  candidates.push("sherpa-onnx-node");
  candidates.push("/usr/lib/deepseek-harness-desktop/resources/app.asar.unpacked/dsh/node_modules/sherpa-onnx-node");
  for (const c of candidates) {
    try { sherpaModule = require(c); break; } catch { /* next */ }
    if (c.startsWith("/")) {
      try { sherpaModule = require(join(c, "sherpa-onnx.js")); break; } catch { /* next */ }
    }
  }
  return sherpaModule;
}

const SAMPLE_RATE = 16000;

/**
 * Transcribe 16k mono WAV bytes with SenseVoice + Silero VAD.
 * Returns {segments:[{start,end,text}], inferenceSeconds}.
 * Loads the model once per process (cached).
 */
let transcriberCache = null;

export async function transcribeWav(wav, { language = "auto", model, vadModel, threads = 2, vadThreshold = 0.5, minSpeechSeconds = 0.25, minSilenceSeconds = 0.5, segmentSeconds = 30 } = {}) {
  const sherpa = loadSherpa();
  if (sherpa === null) throw new Error("sherpa-onnx-node is not resolvable");
  if (transcriberCache === null || transcriberCache.key !== `${model}|${vadModel}`) {
    const nativeConfig = {
      featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
      modelConfig: {
        senseVoice: { model, language: "auto", useInverseTextNormalization: 1 },
        tokens: join(model, "..", "tokens.txt"),
        numThreads: threads,
        provider: "cpu",
        debug: 0,
      },
    };
    const recognizer = new sherpa.OfflineRecognizer(nativeConfig);
    const detector = new sherpa.Vad({
      sileroVad: {
        model: vadModel,
        threshold: vadThreshold,
        minSilenceDuration: minSilenceSeconds,
        minSpeechDuration: minSpeechSeconds,
        maxSpeechDuration: segmentSeconds,
        windowSize: 512,
      },
      sampleRate: SAMPLE_RATE,
      numThreads: threads,
      provider: "cpu",
      debug: 0,
    }, segmentSeconds + minSilenceSeconds + 1);
    transcriberCache = { key: `${model}|${vadModel}`, recognizer, detector, nativeConfig };
  }
  const { recognizer, detector, nativeConfig } = transcriberCache;
  if (ASR_LANGUAGES.includes(language)) nativeConfig.modelConfig.senseVoice.language = language;
  recognizer.setConfig(nativeConfig);
  detector.reset();

  const pcm = new DataView(wav.buffer, wav.byteOffset + 44, wav.byteLength - 44);
  const samples = Float32Array.from({ length: pcm.byteLength / 2 }, (_, i) => pcm.getInt16(i * 2, true) / 32768);

  const started = performance.now();
  const segments = [];
  const drain = () => {
    while (!detector.isEmpty()) {
      const segment = detector.front(false);
      const stream = recognizer.createStream();
      stream.acceptWaveform({ sampleRate: SAMPLE_RATE, samples: segment.samples });
      recognizer.decode(stream);
      const text = recognizer.getResult(stream).text.trim();
      if (text) {
        const start = (segment.start ?? 0) / SAMPLE_RATE;
        const end = (segment.end ?? segment.start ?? 0) / SAMPLE_RATE;
        // Some sherpa builds leave end == start; derive from window length instead.
        const derivedEnd = start + (segment.samples?.length ?? 0) / SAMPLE_RATE;
        segments.push({ start, end: Math.max(end, derivedEnd), text });
      }
      detector.pop();
    }
  };
  for (let offset = 0; offset < samples.length; offset += 512) {
    detector.acceptWaveform(samples.subarray(offset, offset + 512));
    drain();
  }
  detector.flush();
  drain();
  return { segments, inferenceSeconds: Math.round((performance.now() - started) / 100) / 10 };
}

/** Default SenseVoice paths: wherever DSH's dictation feature stores them. */
export function defaultModelPaths(config) {
  const dataRoot = config?.dataRoot ?? join(homedir(), ".dsh", "speech-to-text", "sensevoice");
  const modelDir = config?.modelDirectory ?? join(dataRoot, "models", "sensevoice-onnx");
  const model = [join(modelDir, "model.int8.onnx"), join(modelDir, "model.onnx")].find((p) => existsSync(p));
  const tokens = join(modelDir, "tokens.txt");
  const vad = config?.vadModelPath ?? join(dataRoot, "models", "silero", "silero_vad.onnx");
  const ok = model !== undefined && existsSync(tokens) && existsSync(vad);
  return { ok, model, tokens, vad, modelDir };
}

/** Absolute-path guard: exists, is a regular file. */
export function assertReadableFile(path) {
  if (typeof path !== "string" || path.trim().length === 0) throw new Error("file_path must be a non-empty string");
  if (!existsSync(path) || !statSync(path).isFile()) throw new Error(`no such file: ${path}`);
}
