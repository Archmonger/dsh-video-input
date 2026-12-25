// Auto-detected origins: the plugin reads the OpenAI-compatible endpoints the
// user configured inside DSH instead of asking for a `baseURL` in its patch.
import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";

import { apply } from "../index.js";

/** Serve one fake OpenAI-compatible backend that advertises `/models`. */
async function backend(models) {
  const seen = [];
  const server = http.createServer((request, response) => {
    seen.push({ url: request.url, authorization: request.headers.authorization });
    if (request.url === "/v1/models") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ object: "list", data: models }));
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/v1`,
    seen,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** Build the smallest plugin context the adapter registration path reads. */
function fakeContext({ settings, providers, credentials }) {
  let adapter;
  const ictx = {
    get: (name) => {
      if (name === "attachments") return undefined;
      return undefined;
    },
    llm: {
      registerAdapter: (_ids, registered) => {
        adapter = registered;
      },
    },
    tools: { register: () => undefined },
    connection: { fetch: { register: () => undefined } },
  };
  const ctx = {
    get: (name) => {
      if (name === "settings") return settings;
      if (name === "llm") return { listConfigurableProviders: () => providers };
      if (name === "credentials") return credentials;
      return undefined;
    },
    inject: (_services, callback) => callback(ictx),
  };
  return { ctx, adapter: () => adapter };
}

test("origins are detected from configured DSH providers, labelled and deduplicated", async () => {
  const alpha = await backend([
    { id: "alpha", name: "Alpha", architecture: { input_modalities: ["text", "video"] } },
  ]);
  const beta = await backend([
    { id: "alpha", name: "Alpha", architecture: { input_modalities: ["text", "video"] } },
    { id: "gamma", name: "Gamma", architecture: { input_modalities: ["text", "image"] } },
  ]);
  const resolved = [];
  const { ctx, adapter } = fakeContext({
    settings: {
      describe: () => [{
        ns: "llm-pi-ai",
        value: {
          providers: {
            "prov-a": { baseURL: alpha.url, apiKeyEnv: "PROV_A_KEY" },
            "prov-b": { baseURL: beta.url },
          },
        },
      }],
    },
    providers: [
      { provider: "prov-a", displayName: "A", settingsNs: "llm-pi-ai", settingsPath: ["providers", "prov-a"] },
      { provider: "prov-b", displayName: "B", settingsNs: "llm-pi-ai", settingsPath: ["providers", "prov-b"] },
    ],
    credentials: {
      resolve: async (ref) => {
        resolved.push(ref);
        return ref === "PROV_A_KEY" ? { value: "secret-a" } : undefined;
      },
    },
  });
  try {
    apply(ctx, { video: { enabled: true } });
    const videoAdapter = adapter();
    assert.ok(videoAdapter, "the provider registered");
    const described = await videoAdapter.describeOrigins();
    assert.equal(described.origins.length, 2);
    assert.equal(described.origins[0].provider, "prov-a");
    assert.equal(described.origins[1].provider, "prov-b");
    assert.deepEqual(
      described.origins[0].models.map((model) => [model.id, model.name, model.video]),
      [["alpha", "Alpha", true]],
    );
    // Every raw model is listed for the settings page, hidden ones included;
    // the picker catalog below filters Gamma out because it declares no video.
    assert.deepEqual(
      described.origins[1].models.map((model) => [model.id, model.name, model.video]),
      [["alpha", "Alpha", true], ["gamma", "Gamma", false]],
    );
    const catalog = await videoAdapter.listModels("video-compatible");
    assert.deepEqual(
      catalog.map((model) => [model.id, model.name]),
      [["alpha#prov-a", "Alpha (prov-a)"], ["alpha#prov-b", "Alpha (prov-b)"]],
    );
    // The credential store answered for prov-a; prov-b falls back to the
    // plugin-wide reference, which holds no value, so it stays unauthenticated.
    assert.deepEqual(resolved, ["PROV_A_KEY", "VIDEO_PROVIDER_API_KEY"]);
    assert.equal(alpha.seen[0].authorization, "Bearer secret-a");
    assert.equal(beta.seen[0].authorization, undefined);
  } finally {
    await alpha.close();
    await beta.close();
  }
});

test("an explicit baseURL wins over auto-detection", async () => {
  const backendA = await backend([
    { id: "solo", name: "Solo", architecture: { input_modalities: ["text", "video"] } },
  ]);
  const { ctx, adapter } = fakeContext({
    settings: { describe: () => { throw new Error("must not be read"); } },
    providers: [],
    credentials: undefined,
  });
  try {
    apply(ctx, { video: { enabled: true, baseURL: backendA.url, origin: "pinned" } });
    const described = await adapter().describeOrigins();
    assert.equal(described.origins.length, 1);
    assert.equal(described.origins[0].provider, "pinned");
    assert.deepEqual(described.origins[0].models.map((model) => model.name), ["Solo"]);
    const catalog = await adapter().listModels("video-compatible");
    assert.deepEqual(catalog.map((model) => model.name), ["Solo (pinned)"]);
  } finally {
    await backendA.close();
  }
});

test("a composition without settings falls back to the built-in endpoint", async () => {
  const { ctx, adapter } = fakeContext({ settings: undefined, providers: [], credentials: undefined });
  apply(ctx, { video: { enabled: true } });
  // The registration path survives without a settings service; the adapter
  // keeps the built-in endpoint (live or not, depending on the machine).
  assert.ok(adapter());
  const described = await adapter().describeOrigins().catch(() => undefined);
  if (described !== undefined) assert.equal(described.origins.length, 1);
});
