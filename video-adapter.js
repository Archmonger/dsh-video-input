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
// - The backend is whatever `config.baseURL` points at (a local server, a LAN
//   box, a hosted endpoint). It reads local files for `video_url` when the
//   caller is on localhost, so we send the absolute path (no base64 blow-up).
// - Some backends refuse media inside a `tool` message ("a tool result cannot
//   hold a video"), so media blocks found in a tool message are lifted into a
//   following user message that carries the same parts.

import fs from "node:fs/promises";

const DEFAULT_BASE_URL = "http://127.0.0.1:8080/v1";
const CATALOG_TTL_MS = 5000;
const DEFAULT_INPUT_MODALITIES = ["text", "image", "video"];

const VIDEO_PARTS = new Set(["video_url", "input_video", "video"]);
const IMAGE_PARTS = new Set(["image_url", "input_image", "image"]);

function trimBase(url) {
  return String(url ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
}

function number(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** Map one backend /v1/models entry into harness model metadata. */
function modelEntry(provider, raw) {
  const id = String(raw?.id ?? "");
  const arch = raw?.architecture ?? {};
  const declared = Array.isArray(arch.input_modalities) ? arch.input_modalities.filter((m) => typeof m === "string") : [];
  const contextWindow = number(raw?.meta?.n_ctx) ?? number(raw?.context_length) ?? number(raw?.max_context_length);
  const inputModalities = declared.length > 0 ? declared : DEFAULT_INPUT_MODALITIES;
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

/** Convert one harness content block into zero or more chat-completions parts. */
async function contentPart(block, { attachments, signal }) {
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
      const source = block.path ?? block.url ?? block.source?.path ?? block.source?.url;
      if (typeof source !== "string" || source.length === 0) {
        return [{ type: "text", text: "[video attachment unavailable]" }];
      }
      const part = { type: "video_url", video_url: { url: source } };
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
  const context = { attachments, signal: options.signal };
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

  return {
    model: options.model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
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
  const baseURL = trimBase(config.baseURL);
  const apiKeyEnv = config.apiKeyEnv ?? "VIDEO_PROVIDER_API_KEY";
  const maxTokensDefault = number(config.maxTokens) ?? 8192;

  function apiKey() {
    const key = process.env[apiKeyEnv];
    return typeof key === "string" && key.length > 0 ? key : undefined;
  }

  function headers(extra) {
    const key = apiKey();
    return {
      ...attributionHeaders?.() ?? {},
      ...key === undefined ? {} : { authorization: `Bearer ${key}` },
      ...extra,
    };
  }

  class VideoAdapter extends LlmAdapter {
    #catalog = undefined;
    #catalogAt = 0;

    providerInfo(provider) {
      return { id: provider, name: providerName };
    }

    async #catalogModels(signal) {
      if (this.#catalog !== undefined && Date.now() - this.#catalogAt < CATALOG_TTL_MS) return this.#catalog;
      const response = await fetch(`${baseURL}/models`, { headers: headers(), signal });
      if (!response.ok) {
        throw new LlmError(`video backend model catalog request failed with HTTP ${response.status}`, "TRANSPORT");
      }
      const body = await response.json();
      const list = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : [];
      const entries = list
        .map((raw) => modelEntry(providerId, raw))
        .filter((entry) => entry.id.length > 0);
      this.#catalog = entries;
      this.#catalogAt = Date.now();
      return entries;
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
      const entries = await this.#catalogModels(signal);
      const found = entries.find((entry) => entry.id === model);
      const base = found ?? { provider, id: model, name: model, inputModalities: DEFAULT_INPUT_MODALITIES };
      const isVideo = Array.isArray(base.inputModalities) && base.inputModalities.includes("video");
      return {
        provider,
        id: model,
        name: base.name ?? model,
        inputModalities: base.inputModalities,
        ...isVideo ? { badge: { text: "video", tone: "info" } } : {},
        ...base.context === undefined ? {} : { context: base.context },
        defaultMaxTokens: maxTokensDefault,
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
      const body = await serializeRequest(options, deps);
      const response = await fetch(`${baseURL}/chat/completions`, {
        method: "POST",
        headers: headers({ "content-type": "application/json", accept: "text/event-stream" }),
        body: JSON.stringify(body),
        signal: options.signal,
      });
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new LlmError(
          `video backend chat request failed with HTTP ${response.status}: ${text.slice(0, 500)}`,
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
