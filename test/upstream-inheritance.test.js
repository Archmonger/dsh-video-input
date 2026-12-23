// test/upstream-inheritance.test.js — adopted models inherit their core
// metadata (context window, output cap, input modalities) from the upstream
// DSH provider their origin label names.
// Run with: node --test test/
//
// The adapter is exercised against a throwaway OpenAI-compatible server whose
// /v1/models report deliberately withholds `architecture` (the way litellm
// does), so the inheritance path — and its fallbacks — are the only thing
// that can fill the gap. Models that declare no video are adopted through the
// origin's `models` whitelist, the same way a settings-page tick admits them.

import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { createVideoAdapter, inheritUpstream, modelEntry, serializeRequest } from "../video-adapter.js";

class StubAdapter {}

class StubError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

function listen(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, baseURL: `http://127.0.0.1:${port}/v1` });
    });
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

function json(res, body, status = 200) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json" });
  res.end(payload);
}

function adapterFor(origins, config = {}, extraDeps = {}) {
  return createVideoAdapter({
    LlmAdapter: StubAdapter,
    LlmError: StubError,
    attributionHeaders: () => ({}),
    getAttachments: () => undefined,
    config: { providerId: "video-compatible", ...config, origins },
    ...extraDeps,
  });
}

// --- inheritUpstream merge rules -------------------------------------------

test("inheritUpstream replaces a guessed modality list with the configured one", () => {
  const base = modelEntry("video-compatible", { id: "DeepSeek-V4.1-Flash" });
  assert.deepEqual(base.inputModalities, ["text", "image"], "no architecture -> the row's guess");
  const merged = inheritUpstream(base, { inputModalities: ["text"], context: { contextWindow: 524288 }, defaultMaxTokens: 32768 });
  assert.deepEqual(merged.inputModalities, ["text"], "the upstream profile's configured list wins");
  assert.deepEqual(merged.context, { contextWindow: 524288 });
  assert.equal(merged.defaultMaxTokens, 32768);
  assert.equal(merged.badge, undefined, "no video -> no badge");
});

test("inheritUpstream lets the configured modalities win while keeping backend video", () => {
  const base = modelEntry("video-compatible", {
    id: "Qwen4-35B-A3B",
    architecture: { input_modalities: ["text", "image", "video"] },
    meta: { n_ctx: 262144 },
  });
  // The person's settings-menu row for this model lists only text — image is
  // no longer expected of it — but the backend's video capability must survive,
  // or native video on this origin would stop passing the gate.
  const merged = inheritUpstream(base, {
    inputModalities: ["text"],
    context: { contextWindow: 262144 },
    defaultMaxTokens: 32768,
  });
  assert.deepEqual(merged.inputModalities, ["text", "video"], "configured list, plus the video the backend declared");
  assert.deepEqual(merged.badge, { text: "video", tone: "info" }, "badge follows the merged list");
  // The upstream profile is still the authority on the capacity figures.
  assert.deepEqual(merged.context, { contextWindow: 262144 });
  assert.equal(merged.defaultMaxTokens, 32768);
});

test("inheritUpstream keeps a forced origin's video on top of upstream modalities", () => {
  // A `force: true` row falls back to the DEFAULT list, which includes video;
  // inheriting must not silently drop the capability the row was set up for.
  const base = modelEntry("video-compatible", { id: "Some-Model" }, ["text", "image", "video"]);
  const merged = inheritUpstream(base, { inputModalities: ["text"] });
  assert.deepEqual(merged.inputModalities, ["text", "video"]);
  assert.deepEqual(merged.badge, { text: "video", tone: "info" }, "badge follows the merged list");
});

test("inheritUpstream is a no-op without usable upstream data", () => {
  const base = modelEntry("video-compatible", { id: "M" });
  assert.equal(inheritUpstream(base, undefined), base);
  assert.equal(inheritUpstream(base, null), base);
  assert.equal(inheritUpstream(base, {}), base);
  assert.equal(inheritUpstream(base, { inputModalities: [], context: {}, defaultMaxTokens: 0 }), base);
});

// --- catalog integration ----------------------------------------------------

test("catalog inherits context, output cap, and modalities from the upstream provider", async (t) => {
  const backend = await listen((req, res) => {
    if (req.url === "/v1/models") {
      return json(res, {
        object: "list",
        data: [
          // litellm-style: no architecture at all.
          { id: "DeepSeek-V4.1-Flash", name: "DeepSeek-V4.1-Flash" },
          // Declares video itself; the configured list wins, but video stays.
          { id: "Qwen4-35B-A3B", name: "Qwen4-35B-A3B", architecture: { input_modalities: ["text", "image", "video"] } },
        ],
      });
    }
    res.writeHead(404).end();
  });
  t.after(() => close(backend.server));

  const asked = [];
  const adapter = adapterFor(
    [{ provider: "litellm-responses", baseURL: backend.baseURL, models: ["DeepSeek-V4.1-Flash", "Qwen4-35B-A3B"] }],
    {},
    {
      resolveUpstreamModel: async (provider, model) => {
        asked.push(`${provider}:${model}`);
        if (model === "DeepSeek-V4.1-Flash") {
          // Text-only upstream: different from the row's text+image guess, so
          // a pass through listModels proves the inherited list really flows.
          return { provider, id: model, inputModalities: ["text"], context: { contextWindow: 524288 }, defaultMaxTokens: 32768 };
        }
        // A model the backend also declares video for: the configured
        // text+image list wins, and the backend's video stays on top.
        return { provider, id: model, inputModalities: ["text", "image"], context: { contextWindow: 262144 }, defaultMaxTokens: 32768 };
      },
    },
  );

  const models = await adapter.listModels("video-compatible");
  assert.deepEqual(asked, ["litellm-responses:DeepSeek-V4.1-Flash", "litellm-responses:Qwen4-35B-A3B"]);
  const flash = models.find((m) => m.id === "DeepSeek-V4.1-Flash");
  assert.deepEqual(flash.inputModalities, ["text"], "listModels carries the inherited modalities");

  const resolved = await adapter.resolveModel("video-compatible", "DeepSeek-V4.1-Flash");
  assert.deepEqual(resolved.context, { contextWindow: 524288 }, "the model card's context window is the upstream one");
  assert.equal(resolved.defaultMaxTokens, 32768, "the output cap is inherited, not the route-wide default");

  const qwen = await adapter.resolveModel("video-compatible", "Qwen4-35B-A3B");
  assert.deepEqual(qwen.inputModalities, ["text", "image", "video"], "backend-declared video survives inheritance");
  assert.equal(qwen.defaultMaxTokens, 32768);
});

test("an origin without inheritance falls back to the route-wide output cap", async (t) => {
  const backend = await listen((req, res) => {
    if (req.url === "/v1/models") return json(res, { object: "list", data: [{ id: "Unlisted-Model" }] });
    res.writeHead(404).end();
  });
  t.after(() => close(backend.server));

  const adapter = adapterFor(
    [{ provider: "litellm-responses", baseURL: backend.baseURL, models: ["Unlisted-Model"] }],
    { maxTokens: 4096 },
    { resolveUpstreamModel: async () => undefined },
  );
  const resolved = await adapter.resolveModel("video-compatible", "Unlisted-Model");
  assert.equal(resolved.defaultMaxTokens, 4096, "video.maxTokens stands in when upstream declares nothing");
  assert.equal(resolved.context, undefined);
});

test("a resolver failure inherits nothing instead of failing the catalog", async (t) => {
  const backend = await listen((req, res) => {
    if (req.url === "/v1/models") return json(res, { object: "list", data: [{ id: "Ghost-Model" }] });
    res.writeHead(404).end();
  });
  t.after(() => close(backend.server));

  const adapter = adapterFor(
    [{ provider: "litellm-responses", baseURL: backend.baseURL, models: ["Ghost-Model"] }],
    {},
    {
      resolveUpstreamModel: async () => {
        throw new Error('pi-ai provider "litellm-responses" has no configured model "Ghost-Model"');
      },
    },
  );
  const models = await adapter.listModels("video-compatible");
  assert.equal(models.length, 1, "the catalog still lists the model");
  assert.deepEqual(models[0].inputModalities, ["text", "image"], "the row's guess stands");
  const resolved = await adapter.resolveModel("video-compatible", "Ghost-Model");
  assert.equal(resolved.context, undefined);
});

test("an origin labeled as this very provider is never resolved through itself", async (t) => {
  const backend = await listen((req, res) => {
    if (req.url === "/v1/models") return json(res, { object: "list", data: [{ id: "Mirror-Model" }] });
    res.writeHead(404).end();
  });
  t.after(() => close(backend.server));

  let calls = 0;
  const adapter = adapterFor(
    [{ provider: "video-compatible", baseURL: backend.baseURL, models: ["Mirror-Model"] }],
    {},
    { resolveUpstreamModel: async () => { calls += 1; return { inputModalities: ["text"] }; } },
  );
  const models = await adapter.listModels("video-compatible");
  assert.equal(calls, 0, "resolving the route through itself would recurse into this catalog");
  assert.deepEqual(models[0].inputModalities, ["text", "image"], "the guess stands when self-resolution is skipped");
});

test("an unlabeled origin inherits nothing even when a resolver is mounted", async (t) => {
  const backend = await listen((req, res) => {
    if (req.url === "/v1/models") return json(res, { object: "list", data: [{ id: "Raw-Model" }] });
    res.writeHead(404).end();
  });
  t.after(() => close(backend.server));

  let calls = 0;
  const adapter = adapterFor(
    [{ baseURL: backend.baseURL, models: ["Raw-Model"] }],
    {},
    { resolveUpstreamModel: async () => { calls += 1; return { inputModalities: ["text"] }; } },
  );
  const models = await adapter.listModels("video-compatible");
  assert.equal(calls, 0, "no provider label -> no upstream to ask");
  assert.deepEqual(models[0].inputModalities, ["text", "image"]);
});
// --- thinking levels and origin labels -------------------------------------

test("a labeled origin's name splits into base name and origin", async () => {
  const { splitOriginLabel } = await import("../video-adapter.js");
  const a = splitOriginLabel("Qwen4-35B-A3B (litellm-responses)");
  assert.deepEqual(a, { name: "Qwen4-35B-A3B", origin: "litellm-responses" });
  // A name without the suffix, or with an empty label, stays whole.
  assert.deepEqual(splitOriginLabel("DeepSeek-V4.1-Flash"), { name: "DeepSeek-V4.1-Flash", origin: undefined });
  // A real adopted name keeps its own parentheses: the regex takes the last group.
  assert.deepEqual(splitOriginLabel("Weird (Model) (local-basalt)"), { name: "Weird (Model)", origin: "local-basalt" });
});

test("a model inherits the upstream profile's reasoning metadata", async (t) => {
  const reasoning = {
    efforts: [
      { id: "low", name: "Low", description: "short thinking" },
      { id: "high", name: "High" },
    ],
    defaultEffort: "high",
  };
  const backend = await listen((req, res) => {
    if (req.url.endsWith("/models")) {
      return json(res, { data: [{ id: "Qwen4-35B-A3B", architecture: { input_modalities: ["video", "text"] } }] });
    }
    res.writeHead(404).end();
  });
  t.after(() => close(backend.server));

  const asked = [];
  const adapter = adapterFor(
    [{ provider: "litellm-responses", baseURL: backend.baseURL, models: ["Qwen4-35B-A3B"] }],
    {},
    {
      resolveUpstreamModel: async (provider, model) => {
        asked.push(`${provider}:${model}`);
        return {
          provider, id: model, name: model, inputModalities: ["video", "text"],
          reasoning, defaultMaxTokens: 1000,
        };
      },
    },
  );
  const resolved = await adapter.resolveModel("video-compatible", "Qwen4-35B-A3B");
  assert.deepEqual(asked, ["litellm-responses:Qwen4-35B-A3B"]);
  assert.deepEqual(resolved.reasoning, reasoning, "the upstream profile's thinking levels flow through");
  assert.equal(resolved.defaultMaxTokens, 1000);
  assert.deepEqual(resolved.badge, { text: "video", tone: "info" });
});

test("a model whose upstream declares no reasoning offers no thinking levels", async (t) => {
  const backend = await listen((req, res) => {
    if (req.url.endsWith("/models")) {
      return json(res, { data: [{ id: "plain-model", architecture: { input_modalities: ["text"] } }] });
    }
    res.writeHead(404).end();
  });
  t.after(() => close(backend.server));

  const adapter = adapterFor(
    [{ provider: "litellm-responses", baseURL: backend.baseURL, models: ["plain-model"] }],
    {},
    {
      resolveUpstreamModel: async (provider, model) => ({
        provider, id: model, name: model, inputModalities: ["text"],
      }),
    },
  );
  const resolved = await adapter.resolveModel("video-compatible", "plain-model");
  assert.equal(resolved.reasoning, undefined);
  // No configured route-wide cap: the adapter's built-in default stands.
  assert.equal(resolved.defaultMaxTokens, 8192);
});

test("malformed upstream reasoning is dropped, not propagated", async () => {
  const { upstreamReasoning } = await import("../video-adapter.js");
  // Empty effort list → nothing to offer.
  assert.equal(upstreamReasoning({ reasoning: { efforts: [] } }), undefined);
  // Duplicate ids collapse to the first; the default must name a listed id.
  assert.deepEqual(upstreamReasoning({
    reasoning: { efforts: [{ id: "low", name: "Low" }, { id: "low", name: "Low again" }], defaultEffort: "low" },
  }), { efforts: [{ id: "low", name: "Low" }], defaultEffort: "low" });
  // Unknown default is dropped; the effort list survives without one.
  assert.deepEqual(upstreamReasoning({
    reasoning: { efforts: [{ id: "high", name: "High" }], defaultEffort: "ultra" },
  }), { efforts: [{ id: "high", name: "High" }] });
  // A missing effort name falls back to the id.
  assert.deepEqual(upstreamReasoning({
    reasoning: { efforts: [{ id: "medium" }] },
  }), { efforts: [{ id: "medium", name: "medium" }] });
  // No reasoning at all, or a non-object, yields undefined.
  assert.equal(upstreamReasoning({}), undefined);
  assert.equal(upstreamReasoning(undefined), undefined);
  assert.equal(upstreamReasoning({ reasoning: "high" }), undefined);
});

test("a requested effort reaches the wire as reasoning_effort", async () => {
  const deps = { getAttachments: () => undefined, config: {} };
  const base = { model: "m", messages: [], stream: true, stream_options: { include_usage: true } };
  const withEffort = await serializeRequest({ ...base, reasoningEffort: "high" }, deps);
  assert.equal(withEffort.reasoning_effort, "high");
  // "off" and an absent effort send nothing, like the host's own path.
  const off = await serializeRequest({ ...base, reasoningEffort: "off" }, deps);
  assert.equal(off.reasoning_effort, undefined);
  const plain = await serializeRequest(base, deps);
  assert.equal(plain.reasoning_effort, undefined);
});

test("legacy reasoning replays text while structured metadata remains authoritative", async () => {
  const assistant = (content, replayState) => ({ role: "assistant", content, source: { replayState } });
  const call = { type: "tool-call", id: "call_1", name: "read", arguments: "{}" };
  const legacy = await serializeRequest({ reasoningCapable: true, messages: [assistant([
    { type: "reasoning", text: "legacy thought" }, call,
  ])] }, {});
  assert.equal(legacy.messages[0].reasoning_content, "legacy thought");
  const toolOnly = await serializeRequest({ reasoningCapable: true, messages: [assistant([call])] }, {});
  assert.equal(toolOnly.messages[0].reasoning_content, "");
  assert.equal(toolOnly.messages[0].content, null);
  const plain = await serializeRequest({ messages: [assistant([call])] }, {});
  assert.equal("reasoning_content" in plain.messages[0], false);
  const interrupted = await serializeRequest({ reasoningCapable: true, messages: [assistant([
    { type: "reasoning", text: "incomplete thought" },
  ])] }, {});
  assert.deepEqual(interrupted.messages, []);
  const details = [{ type: "reasoning.encrypted", id: "rs_1", data: "encrypted" }];
  const signed = await serializeRequest({ reasoningCapable: true, messages: [assistant([
    { type: "reasoning", text: "visible thought" }, call,
  ], { blocks: [{ type: "reasoning", thinkingSignature: JSON.stringify(details) }, { type: "tool-call" }] })] }, {});
  assert.deepEqual(signed.messages[0].reasoning_details, details);
  assert.equal(signed.messages[0].reasoning_content, "");
  assert.equal(signed.messages[0].reasoning, undefined);
  assert.equal(signed.messages[0].tool_calls[0].id, "call_1");
});

test("replay signatures align with full content positions, including opaque text", async () => {
  const call = { type: "tool-call", id: "call_1", name: "read", arguments: "{}" };
  const message = (signature) => ({
    role: "assistant",
    content: [{ type: "text", text: "answer" }, { type: "reasoning", text: "think-A" }, call],
    source: { replayState: { blocks: [{ type: "text" }, { type: "reasoning", thinkingSignature: signature }, { type: "tool-call" }] } },
  });
  const plain = await serializeRequest({ reasoningCapable: true, messages: [message("reasoning")] }, {});
  assert.equal(plain.messages[0].reasoning, "think-A");
  assert.equal(plain.messages[0].reasoning_content, "");
  const details = [{ type: "reasoning.encrypted", id: "rs_1", data: "encrypted" }];
  const signed = await serializeRequest({ reasoningCapable: true, messages: [message(JSON.stringify(details))] }, {});
  assert.deepEqual(signed.messages[0].reasoning_details, details);
  const opaque = JSON.stringify({ field: "reasoning_text", reasoning_opaque: "opaque-token" });
  const replayed = await serializeRequest({ reasoningCapable: true, messages: [message(opaque)] }, {});
  assert.equal(replayed.messages[0].reasoning_text, "think-A");
  assert.equal(replayed.messages[0].reasoning_opaque, "opaque-token");
  assert.equal(replayed.messages[0].reasoning_content, "");
});
