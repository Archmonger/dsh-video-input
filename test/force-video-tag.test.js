// test/force-video-tag.test.js — a model the person force-imported (ticked it
// on the settings page, or sits on a `force: true` origin row) must carry the
// same "Video" tag in the model picker a declared model gets: the picker reads
// the catalog entry, so the tag lives in the entry's modalities and badge —
// never only in the gate that decides whether video mode runs.
// Run with: node --test test/

import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { createVideoAdapter } from "../video-adapter.js";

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

test("a ticked model carries the video tag in the catalog and the resolved info", async (t) => {
  const backend = await listen((req, res) => {
    if (req.url === "/v1/models") {
      return json(res, {
        object: "list",
        data: [{ id: "Ticked-Model", name: "Ticked-Model", architecture: { input_modalities: ["text", "image"] } }],
      });
    }
    res.writeHead(404).end();
  });
  t.after(() => close(backend.server));

  const adapter = adapterFor(
    [{ provider: "local-basalt", baseURL: backend.baseURL }],
    { force: true, forceModels: ["local-basalt:Ticked-Model"] },
  );

  const listed = await adapter.listModels("video-compatible");
  assert.deepEqual(
    listed[0].inputModalities,
    ["text", "image", "video"],
    "the tick adds video to the picker's modality list",
  );
  assert.deepEqual(listed[0].badge, { text: "video", tone: "info" }, "and the video tag");

  const resolved = await adapter.resolveModel("video-compatible", "Ticked-Model");
  assert.ok(resolved.inputModalities.includes("video"), "resolveModel carries the tag too");
  assert.deepEqual(resolved.badge, { text: "video", tone: "info" });

  // The settings page keeps reporting the raw facts: the backend did not
  // declare video, the person ticked it.
  const described = await adapter.describeOrigins();
  const row = described.origins[0].models[0];
  assert.deepEqual([row.video, row.forced], [false, true]);
});

test("a ticked model keeps the configured modalities and gains video on top", async (t) => {
  const backend = await listen((req, res) => {
    if (req.url === "/v1/models") return json(res, { object: "list", data: [{ id: "Ticked-Model" }] });
    res.writeHead(404).end();
  });
  t.after(() => close(backend.server));

  const adapter = adapterFor(
    [{ provider: "litellm-responses", baseURL: backend.baseURL }],
    { force: true, forceModels: ["litellm-responses:Ticked-Model"] },
    {
      // The upstream profile declares text-only for this model.
      resolveUpstreamModel: async () => ({ inputModalities: ["text"], context: { contextWindow: 262144 } }),
    },
  );

  const listed = await adapter.listModels("video-compatible");
  assert.deepEqual(listed[0].inputModalities, ["text", "video"], "the configured list wins, the tick adds video");
  assert.deepEqual(listed[0].badge, { text: "video", tone: "info" });
});

test("a force:true origin tags a model whose backend declared a narrower list", async (t) => {
  const backend = await listen((req, res) => {
    if (req.url === "/v1/models") {
      return json(res, {
        object: "list",
        data: [{ id: "Quiet-Model", architecture: { input_modalities: ["text"] } }],
      });
    }
    res.writeHead(404).end();
  });
  t.after(() => close(backend.server));

  const adapter = adapterFor([{ provider: "local-basalt", baseURL: backend.baseURL, force: true }]);
  const listed = await adapter.listModels("video-compatible");
  assert.deepEqual(listed[0].inputModalities, ["text", "video"], "the row-wide force still tags the model");
  assert.deepEqual(listed[0].badge, { text: "video", tone: "info" });
});

test("a whitelisted but unticked model is adopted without the video tag", async (t) => {
  const backend = await listen((req, res) => {
    if (req.url === "/v1/models") {
      return json(res, {
        object: "list",
        data: [{ id: "Whitelisted", architecture: { input_modalities: ["text", "image"] } }],
      });
    }
    res.writeHead(404).end();
  });
  t.after(() => close(backend.server));

  const adapter = adapterFor(
    [{ provider: "local-basalt", baseURL: backend.baseURL, models: ["Whitelisted"] }],
    { force: true },
  );
  const listed = await adapter.listModels("video-compatible");
  assert.deepEqual(listed[0].inputModalities, ["text", "image"], "adoption alone does not claim video");
  assert.equal(listed[0].badge, undefined);
  assert.equal(adapter.acceptsVideo("Whitelisted"), false, "and the gate agrees");
});