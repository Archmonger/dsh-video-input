// video-adapter.js — an LlmAdapter for any OpenAI-compatible chat/completions
// server that can carry *video* content parts. Powers the "Video Compatible
// Models" provider: a generic, backend-agnostic route so a tool result can hand
// a whole video file to the model that is answering.
//
// Why this file exists: the harness model layer (dsh-llm + the pi-ai adapters)
// transports text and image blocks only; a `video` block would be silently
// dropped before it reached the wire. Registering our own provider route with
// an adapter that speaks the OpenAI chat/completions dialect — and forwards
// video parts — is the only way a tool result can deliver a video natively.
//
// Design notes:
// - `deps` is injected (LlmAdapter, LlmError, attributionHeaders) so the module
//   stays testable outside Electron: the host resolves @deepseek-ai/dsh-llm for
//   us, while a plain node test can pass a stub base class.
// - One provider route can aggregate several OpenAI-compatible endpoints
//   (`config.origins`). Each origin contributes the models it advertises, its
//   model titles are suffixed with the origin provider name so overlapping ids
//   stay distinguishable (`Qwen4-35B-A3B (local-basalt)`), and a call is routed
//   back to the origin the selected model came from. Without `origins`, the
//   single `config.baseURL` endpoint remains the only origin.
// - Adopted models inherit their core information (context window, output
//   cap, input modalities) from the upstream DSH provider the origin label
//   names, so a model picked here carries the same capabilities the host
//   already knows about it on its origin route. The configured modalities win;
//   a backend that declares video (or a forced row) keeps video on top. A
//   ticked model, or one on a `force: true` row, carries the picker's video
//   tag too, so the tag and the video gate never disagree.
// - A backend is a local server, a LAN box, or a hosted endpoint, and none of
//   them can read this machine's files: a `video_url` carrying a local path is
//   rejected by OpenAI-compatible servers (b-line: "unsupported media URL").
//   So a local file is read here and inlined as a `data:` URL, capped by
//   `video.maxBytes` (default 512 MiB). `data:`/`http(s):` sources pass through.
// - Some backends refuse media inside a `tool` message ("a tool result cannot
//   hold a video"), so media blocks found in a tool message are lifted into a
//   following user message that carries the same parts.

import fs from "node:fs/promises";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_BASE_URL = "http://127.0.0.1:8080/v1";
  const CATALOG_TTL_MS = 5000;
  // A dead origin stays remembered this long so the picker does not stall on
  // its timeout every five seconds while the person is choosing a model.
  const FAILURE_TTL_MS = 30_000;
const CATALOG_TIMEOUT_MS = 8000;
/**
 * Modalities assumed when a backend's model card says nothing about them.
 * Video is deliberately absent: most OpenAI-compatible catalogs (litellm,
 * plain llama.cpp) omit `architecture.input_modalities`, and guessing "video"
 * there would advertise models that cannot accept video parts at all. A video
 * backend that omits the field is covered by the escape hatch instead — tick
 * the model in the settings page, or set `force: true` on the origin row.
 */
const BASE_INPUT_MODALITIES = ["text", "image"];
/** Modalities for an origin row that declares `force: true` (every model serves video). */
const DEFAULT_INPUT_MODALITIES = ["text", "image", "video"];

const VIDEO_PARTS = new Set(["video_url", "input_video", "video"]);
const IMAGE_PARTS = new Set(["image_url", "input_image", "image"]);

/** Cap for inlining a local video file as a data URL; mirrors the tool's `video.maxBytes` gate (default 512 MiB). */
const DEFAULT_MAX_INLINE_BYTES = 512 * 1024 * 1024;

/** MIME per video extension, used when the block does not declare `mediaType`. */
const VIDEO_MIME_BY_EXTENSION = new Map([
  [".mp4", "video/mp4"],
  [".m4v", "video/mp4"],
  [".mov", "video/quicktime"],
  [".webm", "video/webm"],
  [".mkv", "video/x-matroska"],
  [".avi", "video/x-msvideo"],
  [".ogv", "video/ogg"],
  [".wmv", "video/x-ms-wmv"],
  [".flv", "video/x-flv"],
  [".mpg", "video/mpeg"],
  [".mpeg", "video/mpeg"],
  [".mts", "video/mp2t"],
  [".ts", "video/mp2t"],
  [".3gp", "video/3gpp"],
  [".3g2", "video/3gpp2"],
]);

function trimBase(url) {
  return String(url ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
}

function number(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** Read a config value that may be a live reference (volatile field) or a plain value. */
function live(value) {
  return value !== null && typeof value === "object" && typeof value.get === "function" ? value.get() : value;
}

/** Normalize one `video.origins[]` row into the shape the adapter routes with. */
function normalizeOrigin(raw, fallback = {}) {
  const source = raw ?? {};
  const provider = typeof source.provider === "string" && source.provider.trim().length > 0
    ? source.provider.trim()
    : undefined;
  const apiKeyEnv = typeof source.apiKeyEnv === "string" && source.apiKeyEnv.length > 0
    ? source.apiKeyEnv
    : typeof fallback.apiKeyEnv === "string" && fallback.apiKeyEnv.length > 0
      ? fallback.apiKeyEnv
      : undefined;
  return {
    provider,
    baseURL: trimBase(source.baseURL ?? fallback.baseURL),
    apiKeyEnv,
    // Only a row's own `force` makes it video-serving; the top-level
    // `video.force` is a permission gate for per-model ticks, not a blanket
    // switch, so it is deliberately not inherited here.
    force: source.force === true,
    models: Array.isArray(source.models)
      ? source.models.filter((model) => typeof model === "string" && model.length > 0)
      : [],
    headers: source.headers !== null && typeof source.headers === "object" && !Array.isArray(source.headers)
      ? { ...source.headers }
      : undefined,
  };
}

/**
 * Expand `video.origins` into routing rows. A config without `origins` keeps the
 * single `video.baseURL` endpoint; `video.origin` optionally labels it.
 */
export function resolveOrigins(config = {}) {
  const rows = Array.isArray(config.origins) ? config.origins.filter((row) => row !== null && typeof row === "object") : [];
  if (rows.length > 0) return rows.map((row) => normalizeOrigin(row, config));
  return [normalizeOrigin({ provider: config.origin }, config)];
}

/** `Qwen4-35B-A3B (local-basalt)`, or the bare name when the label is undefined. */
function originSuffix(label) {
  return label === undefined ? "" : ` (${label})`;
}

/**
 * Split the catalog title the route builds back into its parts: the base name
 * and the origin label, or the name unchanged when it carries no suffix. The
 * suffix is the only channel a catalog entry has — the picker's catalog
 * projection drops every field the adapter did not declare — so the client
 * label slot parses it back to render the origin as its own tag.
 *
 * When `id` is origin-scoped (`Qwen4-35B-A3B#local-basalt`) the scope after
 * the last `#` is the authority: only a matching ` (label)` suffix is
 * stripped, so a model whose own name ends in parentheses (`Auto (Prefer
 * Smart)`) is never split into a fake origin tag and the label cannot
 * disagree with the origin the id routes to. A bare id keeps the legacy
 * suffix rule.
 */
export function splitOriginLabel(name, id) {
  if (typeof name !== "string") return { name: String(name ?? ""), origin: undefined };
  if (typeof id === "string" && id.includes("#")) {
    const tag = id.slice(id.lastIndexOf("#") + 1);
    const suffix = ` (${tag})`;
    if (tag.length > 0 && name.endsWith(suffix)) {
      return { name: name.slice(0, name.length - suffix.length), origin: tag };
    }
    return { name, origin: undefined };
  }
  const match = /^(.*) \(([^()]*)\)$/s.exec(name);
  if (match === null || match[2].length === 0) return { name, origin: undefined };
  return { name: match[1], origin: match[2] };
}

/**
 * A stable, unique tag for every origin of one build: the provider label, or
 * the trimmed endpoint when the origin is unlabeled, with a `~2`, `~3`…
 * suffix when two origins would share the same tag — numbered by endpoint so
 * the tag never depends on the order the origins were listed or adopted. A
 * `#` in the key is escaped so the tag itself can never split a scoped id.
 */
function originTags(origins) {
  const groups = new Map();
  for (const origin of origins) {
    const key = originKey(origin).replaceAll("#", "%23");
    const bucket = groups.get(key) ?? [];
    bucket.push(origin);
    groups.set(key, bucket);
  }
  const tags = new Map();
  for (const [key, bucket] of groups) {
    const ranked = [...bucket].sort((a, b) => trimBase(a.baseURL).localeCompare(trimBase(b.baseURL)));
    ranked.forEach((origin, index) => tags.set(origin, index === 0 ? key : `${key}~${index + 1}`));
  }
  return tags;
}

/**
 * Per-build identity for the origins: `tags` (unique label per origin),
 * `labels` (the title suffix — `undefined` for a lone unlabeled endpoint) and
 * `scopes` (the id scope — only a multi-origin list scopes ids, so a
 * single-origin catalog keeps the plain backend ids sessions already store).
 */
function catalogScope(origins) {
  const tags = originTags(origins);
  const labels = new Map();
  const scopes = new Map();
  const lone = origins.length === 1;
  for (const origin of origins) {
    const tag = tags.get(origin);
    labels.set(origin, lone && origin.provider === undefined ? undefined : tag);
    scopes.set(origin, lone ? undefined : tag);
  }
  return { tags, labels, scopes };
}

/**
 * Turn one backend model into a catalog entry for this route. `label` is the
 * title suffix and `scope` the id scope (both `undefined` for a single-origin
 * catalog), so in a multi-origin catalog the id, the title and the origin the
 * id routes to are derived from the same tag: `Qwen4-35B-A3B#local-basalt`
 * is always titled `Qwen4-35B-A3B (local-basalt)` and never handed to another
 * origin when origins are added, reordered or dropped out of the video group.
 * `upstreamId` keeps the name the backend itself answers to.
 */
function catalogEntry(origin, base, label, scope) {
  return {
    ...base,
    id: scope === undefined ? base.id : `${base.id}#${scope}`,
    name: `${base.name}${originSuffix(label)}`,
    origin,
    upstreamId: base.id,
  };
}

/** Stable label for one origin: its provider name, else the endpoint it reads. */
function originKey(origin) {
  return origin.provider ?? trimBase(origin.baseURL);
}

/**
 * The models this provider exposes that also belong to an origin provider
 * group, keyed by that group's provider id: `Map<provider, Set<backend id>>`.
 * Only entries whose origin carries a `provider` label contribute, and the
 * label is the provider id DSH auto-detection read from the profile.
 */
export function hiddenOriginModels(entries) {
  const hidden = new Map();
  for (const entry of entries) {
    const provider = entry?.origin?.provider;
    const id = entry?.upstreamId;
    if (typeof provider !== "string" || provider.length === 0) continue;
    if (typeof id !== "string" || id.length === 0) continue;
    const bucket = hidden.get(provider) ?? new Set();
    bucket.add(id);
    hidden.set(provider, bucket);
  }
  return hidden;
}

/**
 * Drop every hidden model from its origin provider's group. A group left with
 * no models disappears with them, so the picker never shows an empty region.
 * @returns the filtered groups, or undefined when the catalog is unchanged.
 */
export function hideOriginGroups(groups, hidden) {
  if (!Array.isArray(groups) || hidden.size === 0) return undefined;
  let changed = false;
  const kept = [];
  for (const group of groups) {
    const drop = hidden.get(group?.id);
    if (drop === undefined) {
      kept.push(group);
      continue;
    }
    const models = (group.models ?? []).filter((model) => !drop.has(model?.id));
    if (models.length === (group.models ?? []).length) {
      kept.push(group);
      continue;
    }
    changed = true;
    if (models.length === 0) continue;
    kept.push({ ...group, models });
  }
  return changed ? kept : undefined;
}

/** The `video.forceModels` key of one backend model: `<origin>:<backend id>`. */
function forceKey(origin, modelId) {
  return `${originKey(origin)}:${modelId}`;
}

/**
 * Whether an origin contributes this backend model to the video catalog: a
 * per-row whitelist wins, then a forced model (the person ticked it in the
 * plugin's settings page), then the row-wide force, then the declared modality.
 */
function originKeeps(origin, base, forced) {
  if (origin.models.length > 0) return origin.models.includes(base.id);
  return forced.has(forceKey(origin, base.id)) || origin.force || base.inputModalities.includes("video");
}

/**
 * Whether the route treats a kept model as video-capable by force: its origin
 * row forces the whole endpoint, or the person ticked the model on the
 * settings page while forcing is allowed. Mirrors `acceptsVideo`, so the
 * picker's video tag and the video gate never disagree.
 */
function treatedAsVideo(origin, base, active) {
  return origin.force === true || active.has(forceKey(origin, base.id));
}

/**
 * Give a forced model the same video tag a declared model gets. The picker
 * reads the catalog entry, so a tick has to show up in the entry's modalities
 * and badge — not only in the gate that decides whether video mode runs.
 */
function markForcedVideo(entry) {
  if (entry.inputModalities.includes("video")) return entry;
  return {
    ...entry,
    inputModalities: [...entry.inputModalities, "video"],
    badge: { text: "video", tone: "info" },
  };
}

/** Map one backend /v1/models entry into harness model metadata. */
function modelEntry(provider, raw, fallback = BASE_INPUT_MODALITIES) {
  const id = String(raw?.id ?? "");
  const arch = raw?.architecture ?? {};
  const declared = Array.isArray(arch.input_modalities) ? arch.input_modalities.filter((m) => typeof m === "string") : [];
  const contextWindow = number(raw?.meta?.n_ctx) ?? number(raw?.context_length) ?? number(raw?.max_context_length);
  const inputModalities = declared.length > 0 ? declared : fallback;
  const isVideo = inputModalities.includes("video");
  return {
    provider,
    id,
    name: String(raw?.name ?? id),
    ...raw?.description ? { description: String(raw.description) } : {},
    inputModalities,
    ...isVideo ? { badge: { text: "video", tone: "info" } } : {},
    ...contextWindow ? { context: { contextWindow } } : {},
  };
}

/**
 * Merge the core metadata the upstream DSH provider declares for one model
 * into the entry adopted from its origin endpoint. The upstream profile is
 * the authority: it carries the context window, the output cap, and the
 * input modalities the person configured in the main settings menu, so those
 * values win over anything the endpoint's /v1/models report guesses. The one
 * thing the endpoint keeps a vote on is `video` — a backend that declares it
 * (or a row set up to force it) still carries video on top of whatever the
 * config lists, because that declaration is what makes native video work.
 * The badge follows the merged list. The upstream profile is also the sole
 * authority on thinking levels: the reasoning metadata it declares for the
 * model (its effort list and default) is inherited whole, so a model picked
 * through this route offers the same thinking levels its origin provider does.
 * @param base - the entry built from the backend's /v1/models report.
 * @param upstream - the resolved upstream model info, or undefined.
 * @returns the merged entry, or `base` unchanged when upstream adds nothing.
 */
export function inheritUpstream(base, upstream) {
  if (upstream === undefined || upstream === null || typeof upstream !== "object") return base;
  const out = { ...base };
  let changed = false;
  if (Array.isArray(upstream.inputModalities) && upstream.inputModalities.length > 0) {
    const modalities = [...upstream.inputModalities];
    if (base.inputModalities.includes("video") && !modalities.includes("video")) modalities.push("video");
    out.inputModalities = modalities;
    const isVideo = modalities.includes("video");
    if (isVideo && out.badge === undefined) out.badge = { text: "video", tone: "info" };
    if (!isVideo && out.badge !== undefined) delete out.badge;
    changed = true;
  }
  const window = upstream.context?.contextWindow;
  if (typeof window === "number" && window > 0 && base.context?.contextWindow !== window) {
    out.context = { contextWindow: window };
    changed = true;
  }
  const maxTokens = upstream.defaultMaxTokens;
  if (typeof maxTokens === "number" && maxTokens > 0) {
    out.defaultMaxTokens = maxTokens;
    changed = true;
  }
  // Thinking levels: inherit the upstream profile's reasoning metadata whole.
  // The host only offers an effort the resolved model declares, and rejects an
  // unsupported explicit effort before the call, so carrying the upstream list
  // (and its default) is what makes a video-picked model accept the same
  // thinking levels its origin provider does. An upstream without reasoning
  // (a model that declares none) leaves the entry without one — no effort is
  // invented for it.
  const reasoning = upstreamReasoning(upstream);
  if (reasoning !== undefined) {
    out.reasoning = reasoning;
    changed = true;
  }
  return changed ? out : base;
}

/**
 * Normalize one upstream profile's reasoning metadata into the shape the
 * harness validates: a non-empty effort list of unique ids with names, and a
 * default that names one of them. Anything malformed (an empty list, a
 * duplicate id, an unknown default) is dropped rather than propagated — the
 * route then simply offers no thinking levels for that model, the same as an
 * upstream that declares none, instead of failing the whole catalog.
 */
export function upstreamReasoning(upstream) {
  const source = upstream?.reasoning;
  if (source === undefined || source === null || typeof source !== "object") return undefined;
  const efforts = Array.isArray(source.efforts) ? source.efforts : [];
  const normalized = [];
  const seen = new Set();
  for (const effort of efforts) {
    if (effort === undefined || effort === null || typeof effort !== "object") continue;
    const id = typeof effort.id === "string" ? effort.id : "";
    if (id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    const name = typeof effort.name === "string" && effort.name.length > 0 ? effort.name : id;
    const description = typeof effort.description === "string" && effort.description.length > 0
      ? effort.description
      : undefined;
    normalized.push({ id, name, ...(description === undefined ? {} : { description }) });
  }
  if (normalized.length === 0) return undefined;
  const defaultEffort = typeof source.defaultEffort === "string" && seen.has(source.defaultEffort)
    ? source.defaultEffort
    : undefined;
  return { efforts: normalized, ...(defaultEffort === undefined ? {} : { defaultEffort }) };
}

/** Resolve a durable image attachment into a data URL the backend can read. */
async function imageDataUrl(attachments, ref, signal) {
  if (!attachments || ref === undefined || ref === null) return undefined;
  let hostPath;
  try {
    hostPath = attachments.imageHostPath?.(ref) ?? attachments.fileHostPath?.(ref);
  } catch {
    return undefined;
  }
  if (hostPath === undefined) return undefined;
  signal?.throwIfAborted?.();
  const bytes = await fs.readFile(hostPath);
  const mediaType = ref.mediaType ?? "image/jpeg";
  return `data:${mediaType};base64,${bytes.toString("base64")}`;
}

/** Whether a media source is a URL the backend can fetch by itself. */
function isRemoteMediaUrl(source) {
  return /^(?:https?|data):/i.test(source);
}

/**
 * Read one local video file and inline it as a data URL, because a backend
 * cannot see this machine's filesystem. Returns `{ url }`, or `{ error }`
 * explaining why the file could not be sent — callers degrade to a text part.
 */
async function inlineVideoFile(source, { mediaType, maxBytes, signal }) {
  let path = source;
  if (/^file:/i.test(source)) {
    try {
      path = fileURLToPath(source);
    } catch {
      return { error: `cannot parse file URL: ${source}` };
    }
  }
  signal?.throwIfAborted?.();
  let bytes;
  try {
    bytes = await fs.readFile(path);
  } catch (error) {
    return { error: `cannot read ${path}: ${error?.message ?? error}` };
  }
  signal?.throwIfAborted?.();
  if (bytes.byteLength > maxBytes) {
    const mib = (n) => Math.round(n / (1024 * 1024));
    return { error: `${path} is ${mib(bytes.byteLength)} MiB, over the ${mib(maxBytes)} MiB inline cap` };
  }
  const declared = typeof mediaType === "string" && mediaType.startsWith("video/") ? mediaType : undefined;
  const mime = declared ?? VIDEO_MIME_BY_EXTENSION.get(extname(path).toLowerCase()) ?? "video/mp4";
  return { url: `data:${mime};base64,${bytes.toString("base64")}` };
}

/** Convert one harness content block into zero or more chat-completions parts. */
async function contentPart(block, { attachments, signal, maxInlineBytes }) {
  switch (block?.type) {
    case "text":
      return block.text ? [{ type: "text", text: String(block.text) }] : [];
    case "image": {
      const url = await imageDataUrl(attachments, block.attachment, signal);
      return url === undefined
        ? [{ type: "text", text: `[image attachment ${String(block.attachment?.attachmentId ?? "unavailable")}]` }]
        : [{ type: "image_url", image_url: { url } }];
    }
    case "video": {
      let source = block.path ?? block.url ?? block.source?.path ?? block.source?.url;
      let mediaType = block.mediaType;
      if ((typeof source !== "string" || source.length === 0) && block.attachment !== undefined && attachments !== undefined) {
        // A durable attachment (e.g. a video dropped into the chat) resolves
        // through the attachments service, the way image blocks do.
        try {
          source = attachments.videoHostPath?.(block.attachment) ?? attachments.fileHostPath?.(block.attachment);
          mediaType = mediaType ?? block.attachment?.mediaType;
        } catch {
          source = undefined;
        }
      }
      if (typeof source !== "string" || source.length === 0) {
        return [{ type: "text", text: "[video attachment unavailable]" }];
      }
      let url = source;
      if (!isRemoteMediaUrl(source)) {
        // The backend cannot read this machine's files: inline the video as a
        // data URL so the request is self-contained (see the design note above).
        const inlined = await inlineVideoFile(source, { mediaType, maxBytes: maxInlineBytes, signal });
        if (inlined.error !== undefined) {
          return [{ type: "text", text: `[video attachment could not be sent: ${inlined.error}]` }];
        }
        url = inlined.url;
      }
      const part = { type: "video_url", video_url: { url } };
      if (number(block.fps)) part.fps = number(block.fps);
      if (number(block.maxFrames)) part.max_frames = number(block.maxFrames);
      return [part];
    }
    case "file":
      return [{ type: "text", text: `[file ${String(block.name ?? block.attachment?.attachmentId ?? "attachment")}]` }];
    default:
      return [];
  }
}

function isMediaPart(part) {
  return part?.type !== undefined && (VIDEO_PARTS.has(part.type) || IMAGE_PARTS.has(part.type));
}

/** Serialize the harness request into one chat/completions body. */
async function serializeRequest(options, deps) {
  const attachments = deps.getAttachments?.();
  const configuredCap = Number(deps.config?.maxBytes);
  const context = {
    attachments,
    signal: options.signal,
    maxInlineBytes: Number.isFinite(configuredCap) && configuredCap > 0 ? configuredCap : DEFAULT_MAX_INLINE_BYTES,
  };
  const messages = [];
  const pendingMedia = [];

  if (typeof options.system === "string" && options.system.trim().length > 0) {
    messages.push({ role: "system", content: options.system });
  }

  for (const message of options.messages) {
    if (message.role === "tool") {
      const text = [];
      const media = [];
      for (const block of message.content) {
        const parts = await contentPart(block, context);
        for (const part of parts) (isMediaPart(part) ? media : text).push(part);
      }
      messages.push({
        role: "tool",
        tool_call_id: String(message.toolCallId ?? ""),
        content: text.map((part) => part.text).join("\n") || "(no output)",
      });
      if (media.length > 0) pendingMedia.push(media);
      continue;
    }
    if (message.role === "assistant") {
      const text = [];
      const calls = [];
      for (const block of message.content) {
        if (block?.type === "text") text.push(String(block.text ?? ""));
        else if (block?.type === "tool-call") {
          calls.push({
            id: String(block.id ?? ""),
            type: "function",
            function: { name: String(block.name ?? ""), arguments: String(block.arguments ?? "{}") },
          });
        }
      }
      const body = text.join("").trim();
      if (body.length === 0 && calls.length === 0) continue;
      messages.push({
        role: "assistant",
        content: body.length > 0 ? body : null,
        ...calls.length > 0 ? { tool_calls: calls } : {},
      });
      continue;
    }
    // user / developer / system history messages
    const parts = [];
    for (const block of message.content) parts.push(...(await contentPart(block, context)));
    if (parts.length === 0) continue;
    const onlyText = parts.every((part) => part.type === "text");
    messages.push({
      role: message.role === "developer" ? "system" : message.role,
      content: onlyText ? parts.map((part) => part.text).join("\n") : parts,
    });
    if (pendingMedia.length > 0) {
      for (const media of pendingMedia.splice(0)) {
        messages.push({ role: "user", content: [{ type: "text", text: "[media attached by the tool result above]" }, ...media] });
      }
    }
  }
  // Tool media with no following message still has to be delivered.
  for (const media of pendingMedia) {
    messages.push({ role: "user", content: [{ type: "text", text: "[media attached by the tool result above]" }, ...media] });
  }

  const tools = Array.isArray(options.tools) && options.tools.length > 0
    ? options.tools.map((tool) => ({
        type: "function",
        function: { name: tool.name, description: tool.description, parameters: tool.parameters },
      }))
    : undefined;

  // The harness validated the effort against the route's inherited reasoning
  // metadata before dispatch (an unsupported one throws before this runs), so
  // forward it as OpenAI-style `reasoning_effort` — the wire form the upstream
  // OpenAI-compatible servers (litellm included) expect. "off" and an absent
  // effort send nothing, exactly like the host's own openai-completions path.
  const reasoningEffort = typeof options.reasoningEffort === "string" && options.reasoningEffort.length > 0 && options.reasoningEffort !== "off"
    ? options.reasoningEffort
    : undefined;

  return {
    model: options.model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
    ...reasoningEffort === undefined ? {} : { reasoning_effort: reasoningEffort },
    ...tools === undefined ? {} : { tools },
    ...options.temperature === undefined ? {} : { temperature: options.temperature },
    ...options.maxTokens === undefined ? {} : { max_tokens: options.maxTokens },
    ...options.stop === undefined ? {} : { stop: options.stop },
  };
}

/** Frame one SSE payload as a JSON object, or undefined for keep-alives. */
function decodeEvent(payload) {
  const trimmed = payload.trim();
  if (trimmed.length === 0 || trimmed === "[DONE]") return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

/** Build the adapter class bound to the injected harness base class. */
export function createVideoAdapter(deps) {
  const { LlmAdapter, LlmError, attributionHeaders } = deps;
  const config = deps.config ?? {};
  const providerId = config.providerId ?? "video-compatible";
  const providerName = config.providerName ?? "Video Compatible Models";
  // Mutable: the settings page's Refresh button adopts a freshly detected
  // origin list at runtime (see adoptDetectedOrigins below).
  let origins = resolveOrigins(config);
  const defaultApiKeyEnv = config.apiKeyEnv ?? "VIDEO_PROVIDER_API_KEY";
  const maxTokensDefault = number(config.maxTokens) ?? 8192;

  /**
   * Resolve one origin's API key. The harness credentials service wins when it
   * is mounted (a stored key may not live in the environment); the environment
   * is only consulted when nothing else can answer.
   */
  async function originKey(origin) {
    const ref = origin.apiKeyEnv ?? defaultApiKeyEnv;
    if (typeof deps.resolveApiKey === "function") {
      try {
        const value = await deps.resolveApiKey(origin, ref);
        if (typeof value === "string" && value.length > 0) return value;
      } catch {
        // A credential-store failure must not take the catalog down; fall back
        // to the environment the way a service-less composition does.
      }
    }
    return process.env[ref];
  }

  async function originHeaders(origin, extra) {
    const key = await originKey(origin);
    return {
      ...attributionHeaders?.() ?? {},
      ...typeof key === "string" && key.length > 0 ? { authorization: `Bearer ${key}` } : {},
      ...origin.headers ?? {},
      ...extra,
    };
  }

  class VideoAdapter extends LlmAdapter {
    #catalog = undefined;
    #catalogAt = 0;
    #failures = new Map();
    // Last catalog each endpoint actually advertised, keyed by trimmed base
    // URL. A provider that goes down keeps serving these models from the
    // picker instead of vanishing with its unreachable group.
    #lastGood = new Map();
    #byId = new Map();
    #raw = [];
    #forcedSignature = "";

    /**
     * The per-model force list plus the permission gate, both read live so a
     * settings-page edit applies at once. `video.force` only *allows* forcing a
     * model that does not declare video; the tick itself is `forceModels`.
     */
    #forced() {
      const allowed = live(config.force) === true;
      const list = live(config.forceModels);
      const keys = Array.isArray(list) ? list.filter((key) => typeof key === "string" && key.length > 0) : [];
      return { allowed, keys, set: new Set(keys), signature: `${allowed ? "1" : "0"}|${keys.join("\n")}` };
    }

    /**
     * The core metadata the upstream DSH provider declares for one adopted
     * model, merged over the backend's report. An origin without a provider
     * label, a resolver that is not mounted, or a resolution failure (an
     * undeclared model, an unavailable service) all leave the backend's own
     * report standing alone.
     */
    async #upstream(origin, base) {
      const provider = origin.provider;
      if (typeof deps.resolveUpstreamModel !== "function") return base;
      if (typeof provider !== "string" || provider.length === 0) return base;
      // Never resolve this route through itself: that would recurse into the
      // very catalog being built.
      if (provider === providerId) return base;
      try {
        return inheritUpstream(base, await deps.resolveUpstreamModel(provider, base.id));
      } catch {
        return base;
      }
    }

    /** The force ticks that currently count: a tick only counts while allowed. */
    #activeForced() {
      const forced = this.#forced();
      return forced.allowed ? forced.set : new Set();
    }

    /**
     * Build one catalog entry: merge the upstream profile, scope the id and
     * title to the origin, and carry the video tag when the origin declares
     * or the tick forces the model. `scope` is the id scope (`undefined`
     * keeps the bare backend id) and `label` the title suffix (`undefined`
     * keeps the bare name).
     */
    async #composeEntry(origin, base, active, label, scope) {
      let entry = catalogEntry(origin, await this.#upstream(origin, base), label, scope);
      // A forced model carries the video tag in the picker, matching the
      // gate — the tick is the person's declaration that it takes video.
      if (treatedAsVideo(origin, base, active)) entry = markForcedVideo(entry);
      return entry;
    }

    /** The raw model lists this build remembers for one origin, or `[]`. */
    #rawModels(origin) {
      return this.#raw.find((result) => result.origin === origin)?.models ?? [];
    }

    /**
     * Map a catalog id back to its origin and the backend id the origin
     * answers to. A scoped id (`Qwen4-35B-A3B#litellm`) names its origin
     * outright — the longest matching tag wins, so a backend id that itself
     * contains `#tag` is not split early. A plain backend id from before ids
     * were scoped keeps the old rule: the first origin that keeps the model,
     * else the first origin that advertises it, else the first origin. `base`
     * is the last known raw model the id names, when a build remembered one.
     */
    #resolveId(model) {
      const scope = catalogScope(origins);
      let best;
      for (const origin of origins) {
        const tag = scope.scopes.get(origin);
        if (tag === undefined || !model.endsWith(`#${tag}`)) continue;
        if (best === undefined || tag.length > best.tag.length) best = { origin, tag };
      }
      if (best !== undefined) {
        const upstreamId = model.slice(0, model.length - best.tag.length - 1);
        return {
          origin: best.origin,
          upstreamId,
          tag: best.tag,
          base: this.#rawModels(best.origin).find((candidate) => candidate.id === upstreamId),
        };
      }
      if (origins.length === 1) {
        const origin = origins[0];
        return {
          origin,
          upstreamId: model,
          tag: undefined,
          base: this.#rawModels(origin).find((candidate) => candidate.id === model),
        };
      }
      const active = this.#activeForced();
      let firstAdvertised;
      let kept;
      for (const origin of origins) {
        const base = this.#rawModels(origin).find((candidate) => candidate.id === model);
        if (base === undefined) continue;
        if (firstAdvertised === undefined) firstAdvertised = { origin, upstreamId: model, base };
        if (kept === undefined && originKeeps(origin, base, active)) kept = { origin, upstreamId: model, base };
      }
      return kept ?? firstAdvertised ?? { origin: origins[0], upstreamId: model };
    }

    /**
     * The entry a stale selection names — a tick was removed, the model
     * stopped declaring video, its origin is in failure backoff, or its
     * origin left the list. The title carries the origin label the current
     * catalog would give it, and the id is rebuilt with the same scope the
     * selection already had, so the label, the picker's selection and the
     * origin the request goes to keep naming one model.
     */
    async #entryFor(model) {
      const active = this.#activeForced();
      const scope = catalogScope(origins);
      const { origin, upstreamId, tag, base } = this.#resolveId(model);
      const source = base ?? { provider: providerId, id: upstreamId, name: upstreamId, inputModalities: BASE_INPUT_MODALITIES };
      return this.#composeEntry(origin, source, active, scope.labels.get(origin), tag);
    }

    /**
     * Resolve a selected model id to the catalog entry that serves it: the
     * built entry when the id is in the catalog, else a rebuild attempt, else
     * the stale entry `#entryFor` maps from the id and the last known model
     * lists. `resolveModel` and the request path both use this, so the model
     * the picker describes and the origin the request is sent to cannot
     * disagree.
     */
    async #target(model, signal) {
      const known = this.#byId.get(model);
      if (known !== undefined) return known;
      try {
        await this.#catalogModels(signal);
      } catch {
        // The catalog can be down while the endpoint itself still answers.
      }
      const refreshed = this.#byId.get(model);
      if (refreshed !== undefined) return refreshed;
      return this.#entryFor(model);
    }

    /** The origin and backend id for a model id, synchronously. */
    #ownerFor(model) {
      const known = this.#byId.get(model);
      if (known !== undefined) return { origin: known.origin, upstreamId: known.upstreamId };
      const { origin, upstreamId } = this.#resolveId(model);
      return { origin, upstreamId };
    }

    providerInfo(provider) {
      return { id: provider, name: providerName };
    }

    async #fetchOriginCatalog(origin, signal) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error("model catalog timed out")), CATALOG_TIMEOUT_MS);
      const relay = () => controller.abort(signal?.reason);
      signal?.addEventListener?.("abort", relay, { once: true });
      try {
        const response = await fetch(`${origin.baseURL}/models`, {
          headers: await originHeaders(origin),
          signal: controller.signal,
        });
        if (!response.ok) {
          throw new LlmError(
            `video backend ${origin.provider ?? origin.baseURL} model catalog request failed with HTTP ${response.status}`,
            "TRANSPORT",
          );
        }
        const body = await response.json();
        const list = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : [];
        const fallback = origin.force ? DEFAULT_INPUT_MODALITIES : BASE_INPUT_MODALITIES;
        return list.map((raw) => modelEntry(providerId, raw, fallback)).filter((entry) => entry.id.length > 0);
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener?.("abort", relay);
      }
    }

    async #catalogModels(signal) {
      const forced = this.#forced();
      // A settings-page edit must show up in the picker at once, not after the
      // cache window, so a changed force list invalidates the cached catalog.
      if (forced.signature !== this.#forcedSignature) {
        this.#catalog = undefined;
        this.#forcedSignature = forced.signature;
      }
      if (this.#catalog !== undefined && Date.now() - this.#catalogAt < CATALOG_TTL_MS) return this.#catalog;
      const byId = new Map();
      const entries = [];
      const failures = [];
      // A tick only counts while forcing is allowed; turning the gate off
      // leaves the ticks stored but stops them from making a model video-capable.
      const active = forced.allowed ? forced.set : new Set();
      const now = Date.now();
      const scope = catalogScope(origins);
      const endpoints = new Set(origins.map((origin) => trimBase(origin.baseURL)));
      // Forget snapshots for endpoints this configuration no longer routes to.
      for (const endpoint of this.#lastGood.keys()) {
        if (!endpoints.has(endpoint)) this.#lastGood.delete(endpoint);
      }
      const results = await Promise.all(origins.map(async (origin) => {
        const endpoint = trimBase(origin.baseURL);
        const lastGood = this.#lastGood.get(endpoint);
        const remembered = this.#failures.get(endpoint);
        if (remembered !== undefined && now - remembered.at < FAILURE_TTL_MS) {
          failures.push({ origin, error: remembered.error });
          // Still inside the backoff window: serve the last catalog this
          // endpoint advertised rather than dropping the origin's models.
          return lastGood === undefined ? undefined : { origin, models: lastGood };
        }
        try {
          const models = await this.#fetchOriginCatalog(origin, signal);
          this.#failures.delete(endpoint);
          this.#lastGood.set(endpoint, models);
          return { origin, models };
        } catch (error) {
          this.#failures.set(endpoint, { at: Date.now(), error });
          failures.push({ origin, error });
          // An unreachable provider keeps its last known models, so the group
          // does not lose them (and their video compatibility) during an
          // outage. Only an endpoint that never answered is dropped.
          return lastGood === undefined ? undefined : { origin, models: lastGood };
        }
      }));
      this.#raw = results.filter((result) => result !== undefined);
      const answered = this.#raw.length;
      for (const result of results) {
        if (result === undefined) continue;
        const label = scope.labels.get(result.origin);
        const scopeTag = scope.scopes.get(result.origin);
        for (const base of result.models) {
          if (!originKeeps(result.origin, base, active)) continue;
          const entry = await this.#composeEntry(result.origin, base, active, label, scopeTag);
          entries.push(entry);
          byId.set(entry.id, entry);
        }
      }
      // Throw only when no origin could be read at all — not when every
      // endpoint failed but a retained snapshot still answered for it.
      if (entries.length === 0 && answered === 0) {
        const first = failures[0]?.error;
        if (first instanceof LlmError) throw first;
        throw new LlmError(
          `video backend model catalog request failed: ${first?.message ?? String(first)}`,
          "TRANSPORT",
        );
      }
      this.#catalog = entries;
      this.#byId = byId;
      this.#catalogAt = Date.now();
      return entries;
    }

    /**
     * Adopt a freshly detected origin list — the settings page's Refresh
     * button re-reads the DSH settings store — and drop the caches that
     * could keep the old list alive: the catalog TTL window and the failure
     * backoff, so every origin is probed again immediately. Endpoints that
     * left the list lose their retained snapshots on the next catalog pass.
     *
     * A scan that found no provider must not wipe the origin list: the
     * default endpoint(s) `fallbackRows` carries replace the empty result,
     * and when even those are empty the current origins stay. Replacing the
     * list with `[]` would leave the catalog with nothing to probe and make
     * every model request fail with an undefined error.
     * @param rows - raw detected origin rows, normalized like config origins.
     * @param fallbackRows - the origins a fresh start with no detection uses
     *   (the plugin default), adopted when detection found none.
     * @returns {{ added: string[], removed: string[] }} endpoint labels that
     *   appeared or disappeared, for the rescan's log line.
     */
    adoptDetectedOrigins(rows, fallbackRows = []) {
      const normalize = (list) => (Array.isArray(list) ? list : [])
        .filter((row) => row !== null && typeof row === "object")
        .map((row) => normalizeOrigin(row, config));
      let next = normalize(rows);
      if (next.length === 0) next = normalize(fallbackRows);
      if (next.length === 0) next = origins;
      const label = (origin) => (origin.provider === undefined ? origin.baseURL : `${origin.provider} (${origin.baseURL})`);
      const before = new Map(origins.map((origin) => [trimBase(origin.baseURL), origin]));
      origins = next;
      this.#catalog = undefined;
      this.#byId = new Map();
      this.#raw = [];
      this.#failures.clear();
      const after = new Set(next.map((origin) => trimBase(origin.baseURL)));
      return {
        added: next.filter((origin) => !before.has(trimBase(origin.baseURL))).map(label),
        removed: [...before.values()].filter((origin) => !after.has(trimBase(origin.baseURL))).map(label),
      };
    }

    /**
     * The settings page's model list: every model each origin advertises,
     * including the ones the video filter currently hides, so the person can
     * tick the model that is video-capable without declaring it.
     */
    async describeOrigins(signal) {
      await this.#catalogModels(signal);
      const forced = this.#forced();
      return {
        origins: this.#raw.map(({ origin, models }) => ({
          provider: origin.provider ?? null,
          baseURL: origin.baseURL,
          force: origin.force,
          models: models.map((base) => ({
            id: base.id,
            name: base.name,
            inputModalities: base.inputModalities,
            video: base.inputModalities.includes("video"),
            forced: forced.set.has(forceKey(origin, base.id)),
            key: forceKey(origin, base.id),
          })),
        })),
        allowed: forced.allowed,
        forceModels: forced.keys,
      };
    }

    /**
     * The models this provider exposes that also exist on an origin provider,
     * for the "hide on the origin provider" picker setting: a map from the
     * origin's provider id to the backend ids its group should stop showing.
     * An empty map means the catalog is unchanged.
     */
    async hiddenOriginModelIds(signal) {
      return hiddenOriginModels(await this.#catalogModels(signal));
    }

    /**
     * Whether the selected catalog model is force-ticked for video input. A
     * tick only counts while `video.force` allows forcing.
     */
    isForcedVideo(modelId) {
      const target = this.#ownerFor(modelId);
      const forced = this.#forced();
      return forced.allowed && forced.set.has(forceKey(target.origin, target.upstreamId));
    }

    /** Whether this route treats a model as video-capable, declared or ticked. */
    acceptsVideo(modelId) {
      const target = this.#ownerFor(modelId);
      if (target.origin.force) return true;
      return this.isForcedVideo(modelId);
    }

    async listModels(provider) {
      const entries = await this.#catalogModels(undefined);
      return entries.map((entry) => ({
        provider,
        id: entry.id,
        name: entry.name,
        ...entry.description === undefined ? {} : { description: entry.description },
        inputModalities: entry.inputModalities,
        ...entry.badge === undefined ? {} : { badge: entry.badge },
      }));
    }

    async resolveModel(provider, model, signal) {
      const base = await this.#target(model, signal);
      const isVideo = Array.isArray(base.inputModalities) && base.inputModalities.includes("video");
      return {
        provider,
        id: model,
        name: base.name ?? model,
        inputModalities: base.inputModalities,
        ...isVideo ? { badge: { text: "video", tone: "info" } } : {},
        // The reasoning the upstream profile declares (effort list + default),
        // so the picker offers this route the same thinking levels its origin
        // provider does. Absent when the upstream declares none.
        ...base.reasoning === undefined ? {} : { reasoning: base.reasoning },
        ...base.context === undefined ? {} : { context: base.context },
        // The upstream provider's per-model cap when one was inherited; the
        // route-wide `video.maxTokens` otherwise.
        defaultMaxTokens: base.defaultMaxTokens ?? maxTokensDefault,
      };
    }

    async prepareCall(provider, model, signal) {
      const info = await this.resolveModel(provider, model, signal);
      return { model: info, stream: (options) => this.stream(options) };
    }

    stream(options) {
      return this.#generate(options);
    }

    async *#generate(options) {
      const target = await this.#target(options.model, options.signal);
      const body = await serializeRequest(options, deps);
      // The picker may have handed us a disambiguated catalog id; the backend
      // only knows the model name it advertised.
      body.model = target.upstreamId;
      const response = await fetch(`${target.origin.baseURL}/chat/completions`, {
        method: "POST",
        headers: await originHeaders(target.origin, { "content-type": "application/json", accept: "text/event-stream" }),
        body: JSON.stringify(body),
        signal: options.signal,
      });
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new LlmError(
          `video backend ${target.origin.provider ?? target.origin.baseURL} chat request failed with HTTP ${response.status}: ${text.slice(0, 500)}`,
          "TRANSPORT",
        );
      }
      if (response.body === null) throw new LlmError("video backend returned no response body", "EMPTY_RESPONSE");

      const blocks = [];
      const byIndex = new Map();
      let textBlock;
      let reasoningBlock;
      let usage;
      let finish;
      const openTool = new Map();
      const decoder = new TextDecoder();
      let buffer = "";

      const openBlock = (block) => {
        block.index = blocks.length;
        blocks.push(block);
        return { type: "block-start", index: block.index, blockType: block.type };
      };

      const consume = (event) => {
        if (event?.error !== undefined) {
          const message = typeof event.error === "string" ? event.error : event.error?.message ?? JSON.stringify(event.error);
          throw new LlmError(`video backend stream error: ${message}`, "TRANSPORT");
        }
        if (event?.usage !== undefined && event.usage !== null) {
          usage = {
            inputTokens: Number(event.usage.prompt_tokens ?? 0),
            outputTokens: Number(event.usage.completion_tokens ?? 0),
          };
        }
        const choice = Array.isArray(event?.choices) ? event.choices[0] : undefined;
        if (choice === undefined) return [];
        const delta = choice.delta ?? {};
        const chunks = [];
        if (typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0) {
          if (reasoningBlock === undefined) {
            reasoningBlock = { type: "reasoning", text: "" };
            chunks.push(openBlock(reasoningBlock));
          }
          reasoningBlock.text += delta.reasoning_content;
          chunks.push({ type: "reasoning-delta", index: reasoningBlock.index, text: delta.reasoning_content });
        }
        if (typeof delta.content === "string" && delta.content.length > 0) {
          if (textBlock === undefined) {
            textBlock = { type: "text", text: "" };
            chunks.push(openBlock(textBlock));
          }
          textBlock.text += delta.content;
          chunks.push({ type: "text-delta", index: textBlock.index, text: delta.content });
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const call of delta.tool_calls) {
            const key = Number.isSafeInteger(call.index) ? call.index : openTool.size;
            let state = openTool.get(key);
            if (state === undefined) {
              state = { id: String(call.id ?? `call_${key}`), name: String(call.function?.name ?? ""), arguments: "" };
              openTool.set(key, state);
              const block = { type: "tool-call", id: state.id, name: state.name, arguments: "" };
              chunks.push(openBlock(block));
              state.block = block;
              chunks.push({ type: "tool-call-delta", index: block.index, id: state.id, name: state.name, argumentsDelta: "" });
            }
            if (typeof call.id === "string" && call.id.length > 0 && state.block.id !== call.id) {
              state.id = call.id;
              state.block.id = call.id;
            }
            if (typeof call.function?.name === "string" && call.function.name.length > 0) {
              // The name may already have been captured at state creation above.
              // Only append when it is genuinely incremental (not a re-send of the
              // full name, which some backends — e.g. llama.cpp — do on the first chunk).
              const chunkName = call.function.name;
              if (state.name.length === 0) {
                state.name = chunkName;
              } else if (chunkName !== state.name && !state.name.endsWith(chunkName)) {
                state.name += chunkName;
              }
              state.block.name = state.name;
            }
            const args = call.function?.arguments;
            if (typeof args === "string" && args.length > 0) {
              state.arguments += args;
              // Keep the emitted block in sync with the accumulated arguments.
              // The harness's BlockAssembler.assemble() returns the block-end
              // block verbatim and discards the streamed deltas, so block-end
              // must carry the full arguments (mirror the name sync below/above).
              state.block.arguments = state.arguments;
              chunks.push({ type: "tool-call-delta", index: state.block.index, id: state.id, argumentsDelta: args });
            }
          }
        }
        if (typeof choice.finish_reason === "string") finish = choice.finish_reason;
        return chunks;
      };

      const reader = response.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let boundary = buffer.indexOf("\n\n");
          let crBoundary = buffer.indexOf("\r\n\r\n");
          while (boundary !== -1 || crBoundary !== -1) {
            const useCr = boundary === -1 || (crBoundary !== -1 && crBoundary < boundary);
            const cut = useCr ? crBoundary : boundary;
            const raw = buffer.slice(0, cut);
            buffer = buffer.slice(cut + (useCr ? 4 : 2));
            for (const line of raw.split("\n")) {
              const payload = line.startsWith("data:") ? line.slice(5) : undefined;
              if (payload === undefined) continue;
              const event = decodeEvent(payload);
              if (event === undefined) continue;
              for (const chunk of consume(event)) yield chunk;
            }
            boundary = buffer.indexOf("\n\n");
            crBoundary = buffer.indexOf("\r\n\r\n");
          }
        }
      } finally {
        try {
          await reader.cancel();
        } catch {
          // The socket may already be closed by an abort.
        }
      }

      // Close every open block in stream order before settling.
      for (const block of blocks) {
        if (block.type === "tool-call") block.arguments = block.arguments.length > 0 ? block.arguments : "{}";
        yield { type: "block-end", index: block.index, block: { ...block } };
      }
      const reason = finish === "tool_calls"
        ? { kind: "tool-calls" }
        : finish === "length"
          ? { kind: "max-tokens" }
          : { kind: "stop" };
      if (blocks.length === 0 && reason.kind === "stop") {
        throw new LlmError("video backend returned no content", "EMPTY_RESPONSE");
      }
      const totals = usage ?? { inputTokens: 0, outputTokens: 0 };
      yield {
        type: "usage",
        usage: { ...totals, totalTokens: totals.inputTokens + totals.outputTokens },
      };
      yield {
        type: "finish",
        reason,
        replayState: {
          response: { kind: "openai-chat", version: 1, model: options.model },
          blocks: blocks.map((block) => ({ type: block.type })),
        },
      };
    }
  }

  return new VideoAdapter();
}

export { serializeRequest, modelEntry };
