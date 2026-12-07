// Smoke tests for the browser half: the plugin must register its own page in
// the Settings menu, ask for the plugin's configuration namespace by the host
// entry id, and stay renderable when the speech Remote (voice input) is absent.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const SOURCE = readFileSync(new URL("../client.js", import.meta.url), "utf8");

/** Minimal React stand-in: the tests never render, only register. */
function reactStub() {
  const state = [];
  return {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: (initial) => [typeof initial === "function" ? initial() : initial, () => {}],
    useEffect: () => {},
    useMemo: (factory) => factory(),
    useCallback: (fn) => fn,
    Fragment: "Fragment",
    __state: state,
  };
}

function primitivesStub() {
  const make = (name) => (props) => ({ type: name, props });
  return { Switch: make("Switch"), Button: make("Button"), StateDot: make("StateDot") };
}

/** Evaluate client.js the way the shell does and return its exports. */
function loadClient({ require: requireImpl }) {
  let exports;
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load: ({ id, factory }) => {
          assert.equal(id, "dsh-video-input");
          exports = factory(requireImpl);
        },
      },
    },
    document: { getElementById: () => null, createElement: () => ({ id: "", textContent: "" }), head: { appendChild() {} } },
    console,
    setTimeout,
    clearTimeout,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(SOURCE, sandbox, { filename: "client.js" });
  return exports;
}

function makeCtx({ withSpeech = true } = {}) {
  const calls = { registrations: [], forms: [], injections: [], speech: [] };
  const form = {
    getSnapshot: () => ({ status: "ready", value: { video: { force: true }, transcribeAudio: false }, revision: 3 }),
    subscribe: () => () => {},
    mutate: async (ops) => { calls.forms.push(["mutate", ops]); return true; },
    set: async (field, value) => { calls.forms.push(["set", field, value]); return true; },
  };
  const ctx = {
    configForms: { get: (id) => { calls.forms.push(["get", id]); return form; } },
    slots: {
      inject: (name, factory) => factory(),
      register: (options, component) => {
        calls.registrations.push({ options, component });
        return { dispose() {} };
      },
    },
    inject: (services, factory) => {
      calls.injections.push(services);
      if (!withSpeech) return;
      const scope = {
        remote: {
          $stream: ({ open }) => {
            const generator = (async function* () {
              yield { value: { providers: [], selection: { providerId: "sensevoice-local" }, limits: {} }, accept() {} };
            })();
            return generator;
          },
          speech: {
            follow: () => (async function* () {})(),
            prepare: (providerId, options) => { calls.speech.push(["prepare", providerId, options]); },
            cancelPreparation: (providerId) => { calls.speech.push(["cancel", providerId]); },
          },
        },
      };
      factory(scope);
    },
    effect: (factory) => { factory(); },
  };
  return { ctx, calls };
}

test("registers one settings section named after the host entry id", () => {
  const client = loadClient({ require: (specifier) => specifier === "react" ? reactStub() : primitivesStub() });
  const { ctx, calls } = makeCtx();
  client.apply(ctx);
  assert.equal(JSON.stringify(client.inject), JSON.stringify(["slots", "configForms"]));
  assert.equal(calls.registrations.length, 1);
  const [{ options, component }] = calls.registrations;
  assert.equal(options.name, "settings.section");
  assert.equal(options.id, "video-input");
  assert.equal(options.order, 60);
  assert.equal(options.label(), "Video Input");
  assert.equal(typeof component, "function");
  assert.equal(JSON.stringify(calls.forms.find((entry) => entry[0] === "get")), JSON.stringify(["get", "video-input"]));
});

test("asks for the speech Remote but still loads without it", () => {
  const client = loadClient({ require: (specifier) => specifier === "react" ? reactStub() : primitivesStub() });
  const { ctx, calls } = makeCtx({ withSpeech: false });
  client.apply(ctx);
  assert.equal(JSON.stringify(calls.injections), JSON.stringify([["remote", "remote.speech"]]));
  assert.equal(calls.registrations.length, 1);
});

test("loads without the UI primitives package", () => {
  const client = loadClient({
    require: (specifier) => {
      if (specifier === "react") return reactStub();
      throw new Error(`Cannot find module '${specifier}'`);
    },
  });
  const { ctx, calls } = makeCtx();
  client.apply(ctx);
  assert.equal(calls.registrations.length, 1);
});
