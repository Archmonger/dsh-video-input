// The settings page's Refresh button: the models route re-reads the DSH
// settings store when the page asks for a rescan, so a provider configured
// after the Host started shows up without a restart — while an explicit
// `baseURL`/`origins` configuration is never overridden by a rescan.
import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";

import { apply } from "../index.js";

/** Serve one fake OpenAI-compatible backend that advertises `/models`. */
async function backend(models) {
  const server = http.createServer((request, response) => {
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
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** The smallest plugin context that captures the models route's handler. */
function fakeContext({ settings, providers, credentials }) {
  let adapter;
  const routes = [];
  const ictx = {
    get: () => undefined,
    llm: {
      registerAdapter: (_ids, registered) => {
        adapter = registered;
      },
    },
    tools: { register: () => undefined },
    connection: { fetch: { register: (route) => { routes.push(route); } } },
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
  return { ctx, adapter: () => adapter, routes };
}

/** One GET against the registered models route, returning the parsed body. */
async function callRoute(route, query = "") {
  const response = await route.fetch(new Request(`http://host/api/video-input/models${query}`));
  const body = await response.json();
  return { status: response.status, body };
}

test("the Refresh flag re-reads the settings store for a provider added after start", async () => {
  const alpha = await backend([
    { id: "alpha", name: "Alpha", architecture: { input_modalities: ["text", "video"] } },
  ]);
  const beta = await backend([
    { id: "beta", name: "Beta", architecture: { input_modalities: ["text", "video"] } },
  ]);
  const store = { providers: { "prov-a": { baseURL: alpha.url, apiKeyEnv: "PROV_A_KEY" } } };
  const { ctx, routes } = fakeContext({
    settings: {
      describe: () => [{ ns: "llm-pi-ai", value: { providers: store.providers } }],
    },
    providers: [
      { provider: "prov-a", displayName: "A", settingsNs: "llm-pi-ai", settingsPath: ["providers", "prov-a"] },
      { provider: "prov-b", displayName: "B", settingsNs: "llm-pi-ai", settingsPath: ["providers", "prov-b"] },
    ],
    credentials: undefined,
  });
  try {
    apply(ctx, { video: { enabled: true } });
    assert.equal(routes.length, 1, "the models route registered");
    const route = routes[0];
    assert.equal(route.path, "/api/video-input/models");

    // Before the rescan the adapter knows only the provider configured at start.
    const first = await callRoute(route);
    assert.equal(first.body.ok, true);
    assert.deepEqual(first.body.value.origins.map((origin) => origin.provider), ["prov-a"]);

    // The user configures prov-b inside DSH while the Host keeps running.
    store.providers["prov-b"] = { baseURL: beta.url };

    // A plain reload must not rescan: the origin list is fixed at build time.
    const plain = await callRoute(route);
    assert.deepEqual(plain.body.value.origins.map((origin) => origin.provider), ["prov-a"]);

    // The Refresh button's flag re-reads the store and adopts the new origin.
    const refreshed = await callRoute(route, "?refresh=1");
    assert.equal(refreshed.body.ok, true);
    assert.deepEqual(refreshed.body.value.origins.map((origin) => origin.provider), ["prov-a", "prov-b"]);
    assert.deepEqual(
      refreshed.body.value.origins[1].models.map((model) => [model.id, model.video]),
      [["beta", true]],
    );

    // After adoption the plain route serves the new list from the catalog.
    const after = await callRoute(route);
    assert.deepEqual(after.body.value.origins.map((origin) => origin.provider), ["prov-a", "prov-b"]);
  } finally {
    await alpha.close();
    await beta.close();
  }
});

test("a rescan drops a provider the user removed from the settings store", async () => {
  const alpha = await backend([
    { id: "alpha", name: "Alpha", architecture: { input_modalities: ["text", "video"] } },
  ]);
  const beta = await backend([
    { id: "beta", name: "Beta", architecture: { input_modalities: ["text", "video"] } },
  ]);
  const store = {
    providers: {
      "prov-a": { baseURL: alpha.url },
      "prov-b": { baseURL: beta.url },
    },
  };
  const { ctx, routes } = fakeContext({
    settings: {
      describe: () => [{ ns: "llm-pi-ai", value: { providers: store.providers } }],
    },
    providers: [
      { provider: "prov-a", displayName: "A", settingsNs: "llm-pi-ai", settingsPath: ["providers", "prov-a"] },
      { provider: "prov-b", displayName: "B", settingsNs: "llm-pi-ai", settingsPath: ["providers", "prov-b"] },
    ],
    credentials: undefined,
  });
  try {
    apply(ctx, { video: { enabled: true } });
    const route = routes[0];
    const before = await callRoute(route);
    assert.deepEqual(before.body.value.origins.map((origin) => origin.provider), ["prov-a", "prov-b"]);

    delete store.providers["prov-b"];
    const refreshed = await callRoute(route, "?refresh=1");
    assert.equal(refreshed.body.ok, true);
    assert.deepEqual(refreshed.body.value.origins.map((origin) => origin.provider), ["prov-a"]);
  } finally {
    await alpha.close();
    await beta.close();
  }
});

test("an explicit baseURL pins the origin list against a rescan", async () => {
  const pinned = await backend([
    { id: "solo", name: "Solo", architecture: { input_modalities: ["text", "video"] } },
  ]);
  const other = await backend([
    { id: "stranger", name: "Stranger", architecture: { input_modalities: ["text", "video"] } },
  ]);
  let reads = 0;
  const { ctx, routes } = fakeContext({
    settings: {
      describe: () => {
        reads += 1;
        return [{ ns: "llm-pi-ai", value: { providers: { "prov-x": { baseURL: other.url } } } }];
      },
    },
    providers: [
      { provider: "prov-x", displayName: "X", settingsNs: "llm-pi-ai", settingsPath: ["providers", "prov-x"] },
    ],
    credentials: undefined,
  });
  try {
    apply(ctx, { video: { enabled: true, baseURL: pinned.url, origin: "pinned" } });
    const route = routes[0];
    const refreshed = await callRoute(route, "?refresh=1");
    assert.equal(refreshed.body.ok, true);
    assert.deepEqual(refreshed.body.value.origins.map((origin) => origin.provider), ["pinned"]);
    // The user's own endpoint is never re-detected, before start or on refresh.
    assert.equal(reads, 0);
  } finally {
    await pinned.close();
    await other.close();
  }
});

test("a rescan that detects no provider keeps the default endpoint instead of an empty list", async () => {
  // No configured provider, so detection finds nothing both at start and on
  // Refresh. The built-in default endpoint must survive the empty scan — an
  // empty origin list makes every catalog request fail with an undefined error.
  const { ctx, routes } = fakeContext({
    settings: { describe: () => [] },
    providers: [],
    credentials: undefined,
  });
  const originalFetch = globalThis.fetch;
  const requested = [];
  globalThis.fetch = async (url) => {
    requested.push(String(url));
    if (String(url) === "http://127.0.0.1:8080/v1/models") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [{ id: "fallback", name: "Fallback", architecture: { input_modalities: ["text", "video"] } }],
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  try {
    apply(ctx, { video: { enabled: true } });
    const route = routes[0];
    const refreshed = await callRoute(route, "?refresh=1");
    assert.equal(refreshed.body.ok, true, "the catalog still answers after an empty rescan");
    assert.deepEqual(
      refreshed.body.value.origins.map((origin) => [origin.provider, origin.baseURL]),
      [[null, "http://127.0.0.1:8080/v1"]],
    );
    assert.deepEqual(
      refreshed.body.value.origins[0].models.map((model) => [model.id, model.video]),
      [["fallback", true]],
    );
    assert.deepEqual(requested, ["http://127.0.0.1:8080/v1/models"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
