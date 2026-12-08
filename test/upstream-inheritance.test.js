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
import { createVideoAdapter, inheritUpstream, modelEntry } from "../video-adapter.js";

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