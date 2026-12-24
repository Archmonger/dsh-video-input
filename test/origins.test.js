// test/origins.test.js — multi-origin catalog + routing checks.
// Run with: node --test test/
//
// The adapter is exercised against two throwaway OpenAI-compatible HTTP servers
// so the aggregation, the `(origin)` title suffix, id disambiguation, and the
// routed chat request are all verified without a real backend.

import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { createVideoAdapter, resolveOrigins } from "../video-adapter.js";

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

function videoModel(id, extra = {}) {
  return {
    id,
    name: id,
    architecture: { input_modalities: ["text", "image", "video"] },
    ...extra,
  };
}

function chatStream(res) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\n`);
  res.write("data: [DONE]\n\n");
  res.end();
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

async function collect(iterable) {
  const chunks = [];
  for await (const chunk of iterable) chunks.push(chunk);
  return chunks;
}

test("resolveOrigins expands origins, keeps force per row, and labels a single endpoint", () => {
  const multi = resolveOrigins({
    force: true,
    baseURL: "http://fallback/v1/",
    origins: [
      { provider: "local-basalt", baseURL: "http://127.0.0.1:8080/v1/" },
      { provider: "litellm", baseURL: "http://specter-nebula:4000/v1", force: true, models: ["Qwen4-35B-A3B", 7] },
    ],
  });
  assert.equal(multi.length, 2);
  assert.equal(multi[0].baseURL, "http://127.0.0.1:8080/v1");
  // The top-level `force` is a permission gate, not a blanket switch: a row
  // without its own `force` does not serve every model as video.
  assert.equal(multi[0].force, false, "top-level force is not inherited");
  assert.deepEqual(multi[0].models, []);
  assert.equal(multi[1].force, true, "a row's own force applies");
  assert.deepEqual(multi[1].models, ["Qwen4-35B-A3B"], "non-string whitelist rows are dropped");

  const single = resolveOrigins({ baseURL: "http://127.0.0.1:8080/v1", origin: "local-basalt" });
  assert.equal(single.length, 1);
  assert.equal(single[0].provider, "local-basalt");

  const unlabeled = resolveOrigins({});
  assert.equal(unlabeled[0].provider, undefined);
  assert.equal(unlabeled[0].baseURL, "http://127.0.0.1:8080/v1");
});

test("catalog aggregates origins, suffixes names, dedupes ids, filters by modality", async (t) => {
  const basalt = await listen((req, res) => {
    if (req.url === "/v1/models") return json(res, catalog([
      videoModel("Qwen4-35B-A3B", { meta: { n_ctx: 262144 } }),
    ]));
    res.writeHead(404).end();
  });
  const litellm = await listen((req, res) => {
    if (req.url === "/v1/models") return json(res, catalog([
      videoModel("Qwen4-35B-A3B"),
      videoModel("Video-Only-Backend-Model"),
      { id: "DeepSeek-V4.1-Flash", name: "DeepSeek-V4.1-Flash", architecture: { input_modalities: ["text"] } },
      { id: "Plain-Model" }, // no architecture -> not assumed video-capable
    ]));
    res.writeHead(404).end();
  });
  t.after(() => Promise.all([close(basalt.server), close(litellm.server)]));

  const adapter = adapterFor([
    { provider: "local-basalt", baseURL: basalt.baseURL },
    { provider: "litellm", baseURL: litellm.baseURL },
  ]);

  const models = await adapter.listModels("video-compatible");
  const byName = new Map(models.map((model) => [model.name, model]));

  assert.deepEqual([...byName.keys()].sort(), [
    "Qwen4-35B-A3B (litellm)",
    "Qwen4-35B-A3B (local-basalt)",
    "Video-Only-Backend-Model (litellm)",
  ]);
  assert.equal(byName.get("Qwen4-35B-A3B (local-basalt)").id, "Qwen4-35B-A3B#local-basalt");
  assert.equal(byName.get("Qwen4-35B-A3B (litellm)").id, "Qwen4-35B-A3B#litellm");
  assert.deepEqual(byName.get("Qwen4-35B-A3B (local-basalt)").badge, { text: "video", tone: "info" });
  for (const model of models) assert.equal(model.provider, "video-compatible");

  // A backend that omits `architecture.input_modalities` (litellm does this
  // for every model) is not assumed to accept video: only an explicit tick,
  // or `force: true` on the origin row, makes such a model video-capable.
  const described = await adapter.describeOrigins();
  const litellmRow = described.origins.find((origin) => origin.provider === "litellm");
  assert.equal(litellmRow.models.find((row) => row.id === "Plain-Model").video, false);
  const forcedOrigin = adapterFor([
    { provider: "litellm", baseURL: litellm.baseURL, force: true },
  ]);
  const forcedNames = (await forcedOrigin.listModels("video-compatible")).map((model) => model.name);
  assert.ok(forcedNames.includes("Plain-Model (litellm)"), "origin force: true serves every model as video");

  const info = await adapter.resolveModel("video-compatible", "Qwen4-35B-A3B#litellm");
  assert.equal(info.name, "Qwen4-35B-A3B (litellm)");
  assert.equal(info.context?.contextWindow, undefined, "litellm did not declare a context window");
  const basaltInfo = await adapter.resolveModel("video-compatible", "Qwen4-35B-A3B");
  assert.equal(basaltInfo.context.contextWindow, 262144);
});

test("stream routes to the origin the selected model came from", async (t) => {
  const seen = [];
  const basalt = await listen((req, res) => {
    if (req.url === "/v1/models") return json(res, catalog([videoModel("Qwen4-35B-A3B")]));
    if (req.url === "/v1/chat/completions") {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        seen.push({ origin: "local-basalt", body: JSON.parse(body) });
        chatStream(res);
      });
      return;
    }
    res.writeHead(404).end();
  });
  const litellm = await listen((req, res) => {
    if (req.url === "/v1/models") return json(res, catalog([videoModel("Qwen4-35B-A3B")]));
    if (req.url === "/v1/chat/completions") {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        seen.push({ origin: "litellm", body: JSON.parse(body) });
        chatStream(res);
      });
      return;
    }
    res.writeHead(404).end();
  });
  t.after(() => Promise.all([close(basalt.server), close(litellm.server)]));

  const adapter = adapterFor([
    { provider: "local-basalt", baseURL: basalt.baseURL },
    { provider: "litellm", baseURL: litellm.baseURL, apiKeyEnv: "TEST_LITELLM_KEY" },
  ]);
  await adapter.listModels("video-compatible");

  process.env.TEST_LITELLM_KEY = "secret";
  const chunks = await collect(adapter.stream({
    model: "Qwen4-35B-A3B#litellm",
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
  }));
  delete process.env.TEST_LITELLM_KEY;

  assert.equal(seen.length, 1);
  assert.equal(seen[0].origin, "litellm");
  assert.equal(seen[0].body.model, "Qwen4-35B-A3B", "backend receives its own model id");
  assert.equal(chunks[0].type, "block-start");
  assert.equal(chunks.at(-1).type, "finish");
});

test("a dead origin does not take down the live one", async (t) => {
  const live = await listen((req, res) => {
    if (req.url === "/v1/models") return json(res, catalog([videoModel("Qwen4-35B-A3B")]));
    res.writeHead(404).end();
  });
  t.after(() => close(live.server));

  const adapter = adapterFor([
    { provider: "dead", baseURL: "http://127.0.0.1:9/v1" },
    { provider: "live", baseURL: live.baseURL },
  ]);
  const models = await adapter.listModels("video-compatible");
  assert.deepEqual(models.map((model) => model.name), ["Qwen4-35B-A3B (live)"]);
});

test("single unlabeled origin keeps bare names and still routes", async (t) => {
  const seen = [];
  const server = await listen((req, res) => {
    if (req.url === "/v1/models") return json(res, catalog([videoModel("Qwen4-35B-A3B")]));
    if (req.url === "/v1/chat/completions") {
      seen.push(req.headers.authorization);
      req.resume();
      req.on("end", () => chatStream(res));
      return;
    }
    res.writeHead(404).end();
  });
  t.after(() => close(server.server));

  process.env.VIDEO_PROVIDER_API_KEY = "legacy-key";
  const adapter = adapterFor([], { baseURL: server.baseURL });

  const models = await adapter.listModels("video-compatible");
  assert.deepEqual(models.map((model) => model.name), ["Qwen4-35B-A3B"]);
  await collect(adapter.stream({
    model: "Qwen4-35B-A3B",
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
  }));
  delete process.env.VIDEO_PROVIDER_API_KEY;
  assert.deepEqual(seen, ["Bearer legacy-key"]);
});

test("a per-model force reveals a hidden model and lists every raw model", async (t) => {
  const server = await listen((req, res) => {
    if (req.url === "/v1/models") {
      return json(res, catalog([
        // Declares text+image only: hidden until the person ticks it.
        { id: "Qwen4-35B-A3B", name: "Qwen4-35B-A3B", architecture: { input_modalities: ["text", "image"] } },
        videoModel("Declared-Video"),
      ]));
    }
    res.writeHead(404).end();
  });
  t.after(() => close(server.server));

  const adapter = adapterFor(
    [{ provider: "local-basalt", baseURL: server.baseURL }],
    { force: true, forceModels: ["local-basalt:Qwen4-35B-A3B"] },
  );

  const models = await adapter.listModels("video-compatible");
  assert.deepEqual(models.map((model) => model.name), [
    "Qwen4-35B-A3B (local-basalt)",
    "Declared-Video (local-basalt)",
  ]);
  assert.equal(adapter.isForcedVideo("Qwen4-35B-A3B"), true);
  assert.equal(adapter.isForcedVideo("Declared-Video"), false, "declared video needs no force");

  const described = await adapter.describeOrigins();
  assert.equal(described.origins.length, 1);
  assert.equal(described.origins[0].provider, "local-basalt");
  assert.deepEqual(
    described.origins[0].models.map((row) => [row.id, row.video, row.forced, row.key]),
    [
      ["Qwen4-35B-A3B", false, true, "local-basalt:Qwen4-35B-A3B"],
      ["Declared-Video", true, false, "local-basalt:Declared-Video"],
    ],
    "the settings page sees hidden models too",
  );
  assert.deepEqual(described.forceModels, ["local-basalt:Qwen4-35B-A3B"]);
  assert.equal(described.allowed, true);
  assert.equal(adapter.acceptsVideo("Qwen4-35B-A3B"), true);
  assert.equal(adapter.acceptsVideo("Declared-Video"), false, "declared video is handled by the modality check, not the escape hatch");
});

test("force only permits ticking; it does not make every model video-capable", async (t) => {
  const server = await listen((req, res) => {
    if (req.url === "/v1/models") {
      return json(res, catalog([
        { id: "text-only", name: "text-only", architecture: { input_modalities: ["text", "image"] } },
        videoModel("Declared-Video"),
      ]));
    }
    res.writeHead(404).end();
  });
  t.after(() => close(server.server));

  const permitted = adapterFor([{ provider: "local-basalt", baseURL: server.baseURL }], { force: true });
  const models = await permitted.listModels("video-compatible");
  assert.deepEqual(models.map((model) => model.name), ["Declared-Video (local-basalt)"]);
  const described = await permitted.describeOrigins();
  assert.equal(described.allowed, true);
  assert.deepEqual(
    described.origins[0].models.map((row) => [row.id, row.video, row.forced]),
    [["text-only", false, false], ["Declared-Video", true, false]],
    "the settings page still lists the unticked model",
  );
  assert.equal(permitted.acceptsVideo("text-only"), false);

  // A tick without permission is stored but inert: the catalog must not grow
  // and the route must not claim the model accepts video.
  const denied = adapterFor(
    [{ provider: "local-basalt", baseURL: server.baseURL }],
    { forceModels: ["local-basalt:text-only"] },
  );
  const deniedModels = await denied.listModels("video-compatible");
  assert.deepEqual(deniedModels.map((model) => model.name), ["Declared-Video (local-basalt)"]);
  assert.equal(denied.isForcedVideo("text-only"), false);
  assert.equal((await denied.describeOrigins()).allowed, false);
});

test("an origin-scoped id names its origin outright and survives origin reordering", async (t) => {
  const seen = [];
  const makeOrigin = (name) => listen((req, res) => {
    if (req.url === "/v1/models") return json(res, catalog([videoModel("Qwen4-35B-A3B")]));
    if (req.url === "/v1/chat/completions") {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        seen.push({ origin: name, model: JSON.parse(body).model });
        chatStream(res);
      });
      return;
    }
    res.writeHead(404).end();
  });
  const basalt = await makeOrigin("local-basalt");
  const litellm = await makeOrigin("litellm");
  t.after(() => Promise.all([close(basalt.server), close(litellm.server)]));

  const adapter = adapterFor([
    { provider: "local-basalt", baseURL: basalt.baseURL },
    { provider: "litellm", baseURL: litellm.baseURL },
  ]);
  const names = new Map((await adapter.listModels("video-compatible")).map((model) => [model.id, model.name]));
  assert.equal(names.get("Qwen4-35B-A3B#local-basalt"), "Qwen4-35B-A3B (local-basalt)");
  assert.equal(names.get("Qwen4-35B-A3B#litellm"), "Qwen4-35B-A3B (litellm)");

  // A Refresh reorders the detected list: the same id keeps naming the same
  // origin and title, and the backend still receives its own model name.
  adapter.adoptDetectedOrigins([
    { provider: "litellm", baseURL: litellm.baseURL },
    { provider: "local-basalt", baseURL: basalt.baseURL },
  ]);
  const reordered = new Map((await adapter.listModels("video-compatible")).map((model) => [model.id, model.name]));
  assert.equal(reordered.get("Qwen4-35B-A3B#local-basalt"), "Qwen4-35B-A3B (local-basalt)");
  assert.equal(reordered.get("Qwen4-35B-A3B#litellm"), "Qwen4-35B-A3B (litellm)");

  await collect(adapter.stream({
    model: "Qwen4-35B-A3B#litellm",
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
  }));
  await collect(adapter.stream({
    model: "Qwen4-35B-A3B#local-basalt",
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
  }));
  assert.deepEqual(seen, [
    { origin: "litellm", model: "Qwen4-35B-A3B" },
    { origin: "local-basalt", model: "Qwen4-35B-A3B" },
  ]);
});

test("removing a tick keeps a scoped selection on the origin its id names", async (t) => {
  const seen = [];
  const basalt = await listen((req, res) => {
    if (req.url === "/v1/models") return json(res, catalog([videoModel("Qwen4-35B-A3B")]));
    if (req.url === "/v1/chat/completions") {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        seen.push({ origin: "local-basalt", model: JSON.parse(body).model });
        chatStream(res);
      });
      return;
    }
    res.writeHead(404).end();
  });
  const litellm = await listen((req, res) => {
    if (req.url === "/v1/models") {
      return json(res, catalog([
        { id: "Qwen4-35B-A3B", name: "Qwen4-35B-A3B", architecture: { input_modalities: ["text", "image"] } },
      ]));
    }
    if (req.url === "/v1/chat/completions") {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        seen.push({ origin: "litellm", model: JSON.parse(body).model });
        chatStream(res);
      });
      return;
    }
    res.writeHead(404).end();
  });
  t.after(() => Promise.all([close(basalt.server), close(litellm.server)]));

  const config = { force: true, forceModels: ["litellm:Qwen4-35B-A3B"] };
  const adapter = adapterFor([
    { provider: "local-basalt", baseURL: basalt.baseURL },
    { provider: "litellm", baseURL: litellm.baseURL },
  ], config);
  const ticked = await adapter.listModels("video-compatible");
  assert.deepEqual(
    ticked.map((model) => [model.id, model.name]),
    [
      ["Qwen4-35B-A3B#local-basalt", "Qwen4-35B-A3B (local-basalt)"],
      ["Qwen4-35B-A3B#litellm", "Qwen4-35B-A3B (litellm)"],
    ],
  );

  // The person removes the tick: the litellm entry drops out of the catalog.
  // The selection still names litellm, so it must keep reading and routing
  // as the litellm model — not silently fall to the first origin.
  config.forceModels.length = 0;
  const after = await adapter.listModels("video-compatible");
  assert.deepEqual(after.map((model) => model.id), ["Qwen4-35B-A3B#local-basalt"]);
  const info = await adapter.resolveModel("video-compatible", "Qwen4-35B-A3B#litellm");
  assert.equal(info.name, "Qwen4-35B-A3B (litellm)");
  assert.equal(info.inputModalities.includes("video"), false);
  assert.equal(adapter.acceptsVideo("Qwen4-35B-A3B#litellm"), false);

  await collect(adapter.stream({
    model: "Qwen4-35B-A3B#litellm",
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
  }));
  assert.deepEqual(seen, [{ origin: "litellm", model: "Qwen4-35B-A3B" }]);
});

test("adoptDetectedOrigins falls back to the default origins when detection finds none", async (t) => {
  const server = await listen((req, res) => {
    if (req.url === "/v1/models") return json(res, catalog([videoModel("Qwen4-35B-A3B")]));
    res.writeHead(404).end();
  });
  t.after(() => close(server.server));

  const adapter = adapterFor([], { baseURL: server.baseURL, origin: "default" });
  const names = async () => (await adapter.listModels("video-compatible")).map((model) => model.name);
  assert.deepEqual(await names(), ["Qwen4-35B-A3B (default)"]);

  // Empty detection adopts the fallback rows the plugin starts with.
  adapter.adoptDetectedOrigins([], [{ provider: "fallback", baseURL: server.baseURL }]);
  assert.deepEqual(await names(), ["Qwen4-35B-A3B (fallback)"]);

  // An empty scan with no fallback keeps the current origins rather than
  // wiping them to [] (which would fail every catalog request).
  adapter.adoptDetectedOrigins([], []);
  assert.deepEqual(await names(), ["Qwen4-35B-A3B (fallback)"]);
  assert.deepEqual(adapter.adoptDetectedOrigins([], []), { added: [], removed: [] });

  // A non-empty detection still wins over the fallback.
  adapter.adoptDetectedOrigins([{ provider: "detected", baseURL: server.baseURL }], [{ provider: "fallback", baseURL: server.baseURL }]);
  assert.deepEqual(await names(), ["Qwen4-35B-A3B (detected)"]);
});
