// test/catalog-hiding.test.js — hiding video models on their origin provider.
// Run with: node --test test/

import assert from "node:assert/strict";
import test from "node:test";
import { hiddenOriginModels, hideOriginGroups } from "../video-adapter.js";
import { installCatalogHiding } from "../index.js";

const catalog = () => ({
  default: { provider: "local-basalt", model: "Qwen4-35B-A3B" },
  routableProviders: ["litellm-responses", "local-basalt", "video-compatible"],
  groups: [
    { id: "litellm-responses", name: "LiteLLM", models: [{ id: "Qwen4-35B-A3B", name: "Qwen4-35B-A3B" }, { id: "DeepSeek-V4.1-Flash", name: "DeepSeek" }] },
    { id: "local-basalt", name: "Basalt", models: [{ id: "Qwen4-35B-A3B", name: "Qwen4-35B-A3B" }] },
    { id: "video-compatible", name: "Video Compatible Models", models: [{ id: "Qwen4-35B-A3B", name: "Qwen4-35B-A3B [local-basalt]" }] },
  ],
  failures: [],
});

test("hiddenOriginModels maps each origin provider to the backend ids it exposes", () => {
  const entries = [
    { id: "Qwen4-35B-A3B", upstreamId: "Qwen4-35B-A3B", origin: { provider: "local-basalt" } },
    { id: "Qwen4-35B-A3B#litellm-responses", upstreamId: "Qwen4-35B-A3B", origin: { provider: "litellm-responses" } },
    { id: "Plain-Model", upstreamId: "Plain-Model", origin: { provider: undefined } },
  ];
  const hidden = hiddenOriginModels(entries);
  assert.deepEqual([...hidden.keys()].sort(), ["litellm-responses", "local-basalt"]);
  assert.deepEqual([...hidden.get("local-basalt")], ["Qwen4-35B-A3B"]);
  assert.deepEqual([...hidden.get("litellm-responses")], ["Qwen4-35B-A3B"]);
});

test("hideOriginGroups drops hidden models and providers left with none", () => {
  const hidden = new Map([["local-basalt", new Set(["Qwen4-35B-A3B"])]]);
  const groups = hideOriginGroups(catalog().groups, hidden);
  assert.equal(groups.length, 2);
  assert.deepEqual(groups.map((group) => group.id), ["litellm-responses", "video-compatible"]);

  const partial = hideOriginGroups(catalog().groups, new Map([["litellm-responses", new Set(["Qwen4-35B-A3B"])]]));
  assert.deepEqual(partial.find((group) => group.id === "litellm-responses").models.map((model) => model.id), ["DeepSeek-V4.1-Flash"]);

  assert.equal(hideOriginGroups(catalog().groups, new Map()), undefined);
  assert.equal(hideOriginGroups(catalog().groups, new Map([["nobody", new Set(["x"])]])), undefined);
});

function fakeContext() {
  const listeners = [];
  const controller = { catalog: async () => catalog() };
  return {
    controller,
    ctx: {
      get: (service) => (service === "modelController" ? controller : undefined),
      on: (event, listener) => { listeners.push({ event, listener }); },
      dispose: () => listeners.filter((entry) => entry.event === "dispose").forEach((entry) => entry.listener()),
    },
  };
}

test("installCatalogHiding filters the picker catalog and keeps the default", async () => {
  const { ctx, controller } = fakeContext();
  const adapter = { hiddenOriginModelIds: async () => new Map([["local-basalt", new Set(["Qwen4-35B-A3B"])]]) };
  installCatalogHiding(ctx, () => adapter, { hideOnOrigin: true }, "video-compatible");

  const filtered = await controller.catalog();
  assert.deepEqual(filtered.groups.map((group) => group.id), ["litellm-responses", "video-compatible"]);
  assert.deepEqual(filtered.routableProviders, ["litellm-responses", "video-compatible"]);
  assert.deepEqual(filtered.default, catalog().default);
});

test("installCatalogHiding leaves the catalog alone when the setting is off", async () => {
  const { ctx, controller } = fakeContext();
  const adapter = { hiddenOriginModelIds: async () => new Map([["local-basalt", new Set(["Qwen4-35B-A3B"])]]) };
  installCatalogHiding(ctx, () => adapter, { hideOnOrigin: { get: () => false } }, "video-compatible");
  assert.deepEqual(await controller.catalog(), catalog());
});

test("installCatalogHiding restores the original catalog on dispose and survives adapter failures", async () => {
  const { ctx, controller } = fakeContext();
  const original = controller.catalog;
  installCatalogHiding(ctx, () => ({ hiddenOriginModelIds: async () => { throw new Error("origin down"); } }), { hideOnOrigin: true }, "video-compatible");
  assert.deepEqual(await controller.catalog(), catalog());
  ctx.dispose();
  assert.equal(controller.catalog, original);
});
