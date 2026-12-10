// test/catalog-retention.test.js — a provider that goes down keeps its models.
// Run with: node --test test/
//
// The picker's "Video Compatible Models" group is built from each origin's
// /v1/models response. When an endpoint becomes unreachable, the adapter must
// keep serving the last catalog that endpoint advertised instead of dropping
// the origin — otherwise the provider's models "magically disappear" from the
// group during an outage. The last known input modalities travel with that
// snapshot, so video compatibility survives the outage too.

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

function catalog(models) {
  return { object: "list", data: models };
}

function videoModel(id) {
  return {
    id,
    name: id,
    architecture: { input_modalities: ["text", "image", "video"] },
  };
}

function adapterFor(origins, config = {}) {
  return createVideoAdapter({
    LlmAdapter: StubAdapter,
    LlmError: StubError,
    attributionHeaders: () => ({ "x-attribution": "test" }),
    getAttachments: () => undefined,
    config: { providerId: "video-compatible", ...config, origins },
  });
}

// A live force list whose signature can be changed to invalidate the catalog
// cache without waiting out CATALOG_TTL_MS. The ticks themselves never match a
// model, so they only act as the cache-busting channel.
function cacheBuster() {
  let ticks = [];
  return {
    ref: { get: () => ticks },
    bump() { ticks = [`__bust__:${ticks.length}`]; },
  };
}

test("a provider that goes down keeps its last known models in the catalog", async (t) => {
  const basalt = await listen((req, res) => {
    if (req.url === "/v1/models") return json(res, catalog([videoModel("Qwen4-35B-A3B")]));
    res.writeHead(404).end();
  });
  const litellm = await listen((req, res) => {
    if (req.url === "/v1/models") return json(res, catalog([videoModel("Other-Video-Model")]));
    res.writeHead(404).end();
  });
  t.after(() => Promise.all([close(basalt.server), close(litellm.server)]));

  const buster = cacheBuster();
  const adapter = adapterFor(
    [
      { provider: "local-basalt", baseURL: basalt.baseURL },
      { provider: "litellm", baseURL: litellm.baseURL },
    ],
    { forceModels: buster.ref },
  );

  const before = await adapter.listModels("video-compatible");
  assert.deepEqual(
    before.map((model) => model.name).sort(),
    ["Other-Video-Model (litellm)", "Qwen4-35B-A3B (local-basalt)"],
  );

  // The provider goes down: the endpoint refuses connections.
  await close(basalt.server);

  buster.bump(); // force the next call to rebuild instead of reading the cache
  const during = await adapter.listModels("video-compatible");
  assert.deepEqual(
    during.map((model) => model.name).sort(),
    ["Other-Video-Model (litellm)", "Qwen4-35B-A3B (local-basalt)"],
    "the unreachable provider's models stay in the group",
  );

  const retained = during.find((model) => model.name === "Qwen4-35B-A3B (local-basalt)");
  assert.deepEqual(retained.inputModalities, ["text", "image", "video"], "last known modalities are retained");
  assert.deepEqual(retained.badge, { text: "video", tone: "info" }, "video compatibility survives the outage");
  assert.equal(retained.provider, "video-compatible");

  // The settings page keeps listing the origin and its models, so the person
  // can still see (and untick) them while the endpoint is down.
  const described = await adapter.describeOrigins();
  const basaltRow = described.origins.find((origin) => origin.provider === "local-basalt");
  assert.ok(basaltRow, "the unreachable origin stays in the settings model list");
  assert.deepEqual(basaltRow.models.map((row) => row.id), ["Qwen4-35B-A3B"]);
  assert.equal(basaltRow.models[0].video, true);

  // Routing still knows which origin the retained model belongs to.
  const info = await adapter.resolveModel("video-compatible", "Qwen4-35B-A3B");
  assert.equal(info.name, "Qwen4-35B-A3B (local-basalt)");
  assert.ok(info.inputModalities.includes("video"));
});

test("every provider down still serves the retained catalog instead of throwing", async (t) => {
  const only = await listen((req, res) => {
    if (req.url === "/v1/models") return json(res, catalog([videoModel("Solo-Video")]));
    res.writeHead(404).end();
  });
  t.after(() => close(only.server));

  const buster = cacheBuster();
  const adapter = adapterFor([{ provider: "solo", baseURL: only.baseURL }], { forceModels: buster.ref });
  assert.deepEqual((await adapter.listModels("video-compatible")).map((model) => model.name), ["Solo-Video (solo)"]);

  await close(only.server);
  buster.bump();

  // All origins are unreachable, but a snapshot answered for each: return it
  // rather than failing the whole catalog.
  const models = await adapter.listModels("video-compatible");
  assert.deepEqual(models.map((model) => model.name), ["Solo-Video (solo)"]);
  assert.deepEqual((await adapter.describeOrigins()).origins[0].models.map((row) => row.id), ["Solo-Video"]);
});

test("an origin that never answered is still dropped", async (t) => {
  const live = await listen((req, res) => {
    if (req.url === "/v1/models") return json(res, catalog([videoModel("Live-Video")]));
    res.writeHead(404).end();
  });
  t.after(() => close(live.server));

  const adapter = adapterFor([
    { provider: "never-answered", baseURL: "http://127.0.0.1:9/v1" },
    { provider: "live", baseURL: live.baseURL },
  ]);
  const models = await adapter.listModels("video-compatible");
  assert.deepEqual(models.map((model) => model.name), ["Live-Video (live)"]);
});

test("a single origin that never answered still fails the catalog", async () => {
  const adapter = adapterFor([{ provider: "down", baseURL: "http://127.0.0.1:9/v1" }]);
  await assert.rejects(() => adapter.listModels("video-compatible"));
});