// test/config.test.js — the settings schema the Host reads for the plugin page.
// Run with: node --test test/

import assert from "node:assert/strict";
import test from "node:test";
import { Config } from "../index.js";

test("the settings schema keeps existing config and exposes live force fields", () => {
  const resolved = Config["~standard"].validate({
    language: "auto",
    video: {
      enabled: true,
      baseURL: "http://127.0.0.1:8080/v1",
      force: false,
      forceModels: ["local-basalt:Qwen4-35B-A3B"],
    },
  });
  assert.equal(resolved.issues, undefined);

  const value = resolved.value;
  // Undeclared keys survive: a partial schema must not strip the endpoint,
  // provider name, origins, fps and the rest of the free-form plugin config.
  assert.equal(value.video.baseURL, "http://127.0.0.1:8080/v1");
  assert.equal(value.language, "auto");

  // Volatile fields resolve to live references so the running plugin reads the
  // person's latest edit instead of the value captured at load.
  assert.equal(value.video.force.get(), false);
  assert.deepEqual(value.video.forceModels.get(), ["local-basalt:Qwen4-35B-A3B"]);

  assert.deepEqual(Config["~standard"].validate({}).value.video.forceModels.get(), []);

  // Hiding a model on its origin provider is on unless the person turns it off.
  assert.equal(Config["~standard"].validate({}).value.video.hideOnOrigin.get(), true);
  assert.equal(Config["~standard"].validate({ video: { hideOnOrigin: false } }).value.video.hideOnOrigin.get(), false);
  const bad = Config["~standard"].validate({ video: { forceModels: "nope" } });
  assert.match(bad.issues[0].message, /expected array/);
});
