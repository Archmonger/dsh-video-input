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
  return { Switch: make("Switch"), Button: make("Button"), StateDot: make("StateDot"), Tag: make("Tag") };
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
    getSnapshot: () => ({ status: "ready", value: { video: { force: true, provider: "video-compatible" }, transcribeAudio: false }, revision: 3 }),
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
  assert.equal(calls.registrations.length, 2);
  const [{ options, component }] = calls.registrations;
  assert.equal(options.name, "settings.section");
  assert.equal(options.id, "video-input");
  assert.equal(options.order, 60);
  assert.equal(options.label(), "Video Input");
  assert.equal(typeof component, "function");
  const label = calls.registrations.find((entry) => entry.options.name === "conversation.input.model.label");
  assert.ok(label !== undefined, "the picker label slot is registered");
  assert.equal(typeof label.component, "function");
  assert.equal(JSON.stringify(calls.forms.find((entry) => entry[0] === "get")), JSON.stringify(["get", "video-input"]));
});

test("asks for the speech Remote but still loads without it", () => {
  const client = loadClient({ require: (specifier) => specifier === "react" ? reactStub() : primitivesStub() });
  const { ctx, calls } = makeCtx({ withSpeech: false });
  client.apply(ctx);
  assert.equal(JSON.stringify(calls.injections), JSON.stringify([["remote", "remote.speech"]]));
  assert.equal(calls.registrations.length, 2);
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
  assert.equal(calls.registrations.length, 2);
});

// --- the picker's model label slot -----------------------------------------

/** Render a registered slot component with the host's owner props. */
function renderLabel(client, props) {
  const { ctx, calls } = makeCtx();
  client.apply(ctx);
  const label = calls.registrations.find((entry) => entry.options.name === "conversation.input.model.label");
  assert.ok(label !== undefined, "the label slot is registered");
  return label.component(props);
}

/** Flatten a rendered tree into its text parts, keeping tag tones.
 * The react stub stores children in the `children` field of the node. */
function nodeChildren(node) {
  if (node === null || node === undefined) return [];
  if (Array.isArray(node)) return node;
  if (typeof node !== "object") return [node];
  const children = node.children;
  if (children === undefined) return [];
  return Array.isArray(children) ? children : [children];
}

function textOf(node) {
  if (node === null || node === undefined) return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (typeof node !== "object") return "";
  return nodeChildren(node).map(textOf).join("");
}

function tagTones(node) {
  const tones = [];
  const walk = (value) => {
    if (value === null || value === undefined) return;
    if (Array.isArray(value)) { value.forEach(walk); return; }
    if (typeof value !== "object") return;
    const props = value.props ?? {};
    if (props["data-tone"] !== undefined) tones.push(props["data-tone"]);
    if (props.tone !== undefined) tones.push(props.tone);
    nodeChildren(value).forEach(walk);
  };
  walk(node);
  return tones;
}

test("the label slot renders the origin provider as its own tag beside the video tag", () => {
  const client = loadClient({ require: (specifier) => specifier === "react" ? reactStub() : primitivesStub() });
  const tree = renderLabel(client, {
    provider: { id: "video-compatible", name: "Video Compatible Models" },
    model: { id: "Qwen4-35B-A3B", name: "Qwen4-35B-A3B (litellm-responses)", badge: { text: "video", tone: "info" } },
    placement: "menu",
    selected: false,
  });
  // Host order: the name first, then the tags — the video badge follows the
  // name in menus, and the origin tag sits beside it.
  assert.equal(textOf(tree), "Qwen4-35B-A3B video litellm-responses");
  assert.deepEqual(tagTones(tree), ["info", "neutral"]);
});

test("the trigger placement puts the tags before the name like the host badge does", () => {
  const client = loadClient({ require: (specifier) => specifier === "react" ? reactStub() : primitivesStub() });
  const tree = renderLabel(client, {
    provider: { id: "video-compatible", name: "Video Compatible Models" },
    model: { id: "Qwen4-35B-A3B", name: "Qwen4-35B-A3B (local-basalt)", badge: { text: "video", tone: "info" } },
    placement: "trigger",
    selected: true,
  });
  assert.equal(textOf(tree), "video local-basalt Qwen4-35B-A3B");
  assert.deepEqual(tagTones(tree), ["info", "neutral"]);
});

test("the label slot leaves other providers' names untouched", () => {
  const client = loadClient({ require: (specifier) => specifier === "react" ? reactStub() : primitivesStub() });
  const tree = renderLabel(client, {
    provider: { id: "litellm-responses", name: "litellm" },
    model: { id: "DeepSeek-V4.1-Flash", name: "DeepSeek-V4.1-Flash" },
    placement: "option",
    selected: false,
  });
  assert.equal(textOf(tree), "DeepSeek-V4.1-Flash");
  assert.deepEqual(tagTones(tree), []);

  // The suffix is the only channel the catalog carries, so a name that ends
  // with parentheses is read as an origin suffix — including one that is really
  // part of the model name. A real adopted name keeps its own parentheses:
  // the suffix regex matches the LAST " (…)" group, so "Weird (Model)
  // (local-basalt)" still renders base "Weird (Model)" + origin "local-basalt".
  const nested = renderLabel(client, {
    provider: { id: "video-compatible", name: "Video Compatible Models" },
    model: { id: "Weird (Model)", name: "Weird (Model) (local-basalt)" },
    placement: "option",
    selected: false,
  });
  // No badge on this model, so only the origin tag renders.
  assert.equal(textOf(nested), "Weird (Model) local-basalt");

  // An adopted model with no badge still carries the origin tag alone.
  const noBadge = renderLabel(client, {
    provider: { id: "video-compatible", name: "Video Compatible Models" },
    model: { id: "text-only", name: "text-only (local-basalt)" },
    placement: "option",
    selected: false,
  });
  assert.equal(textOf(noBadge), "text-only local-basalt");
  assert.deepEqual(tagTones(noBadge), ["neutral"]);
});

test("a scoped id decides the origin tag, so the model's own parentheses stay and the label cannot disagree", () => {
  const client = loadClient({ require: (specifier) => specifier === "react" ? reactStub() : primitivesStub() });
  const scoped = renderLabel(client, {
    provider: { id: "video-compatible", name: "Video Compatible Models" },
    model: { id: "Auto (Prefer Smart)#local-basalt", name: "Auto (Prefer Smart) (local-basalt)" },
    placement: "option",
    selected: false,
  });
  assert.equal(textOf(scoped), "Auto (Prefer Smart) local-basalt");
  assert.deepEqual(tagTones(scoped), ["neutral"]);

  // A title whose suffix does not match the scoped tag keeps its full name
  // and shows no origin tag: the tag never contradicts the routed origin.
  const mismatch = renderLabel(client, {
    provider: { id: "video-compatible", name: "Video Compatible Models" },
    model: { id: "M#litellm", name: "M (local-basalt)" },
    placement: "option",
    selected: false,
  });
  assert.equal(textOf(mismatch), "M (local-basalt)");
  assert.deepEqual(tagTones(mismatch), []);
});
