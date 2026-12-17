// The settings page's Refresh button: it lives in the Models region header,
// stays disabled while a model read is in flight, and asks the plugin route
// for a settings-store rescan when clicked.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const SOURCE = readFileSync(new URL("../client.js", import.meta.url), "utf8");

/**
 * React stand-in that actually renders: function components are invoked with
 * their props (children arrive as props.children), state setters are no-ops
 * and effects never run — enough for one static render pass per test.
 */
function reactStub() {
  return {
    createElement: (type, props, ...children) => {
      // Function components receive children both ways: React passes them as
      // props.children, and the primitive stubs below read them as rest args.
      if (typeof type === "function") return type({ ...(props ?? {}), children }, ...children);
      return { type, props: props ?? {}, children };
    },
    useState: (initial) => [typeof initial === "function" ? initial() : initial, () => {}],
    useEffect: () => {},
    useMemo: (factory) => factory(),
    useCallback: (fn) => fn,
    useRef: (initial) => ({ current: initial }),
    Fragment: "Fragment",
  };
}

/** UI-primitive stand-in that keeps its children so their text is inspectable. */
function primitivesStub() {
  const make = (name) => (props, ...children) => ({ type: name, props: props ?? {}, children });
  return { Switch: make("Switch"), Button: make("Button"), StateDot: make("StateDot"), Tag: make("Tag") };
}

/** Evaluate client.js the way the shell does; `fetchImpl` records route reads. */
function loadClient(fetchImpl) {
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
    AbortController,
    fetch: fetchImpl,
  };
  sandbox.globalThis = sandbox;
  const requireImpl = (specifier) => {
    if (specifier === "react") return reactStub();
    if (specifier.startsWith("@deepseek-ai/dsh-client-ui-primitives")) return primitivesStub();
    throw new Error(`Cannot find module '${specifier}'`);
  };
  vm.runInNewContext(SOURCE, sandbox, { filename: "client.js" });
  return exports;
}

/** The plugin's context: a ready settings form, no speech Remote, slot capture. */
function makeCtx() {
  const registrations = [];
  const form = {
    getSnapshot: () => ({
      status: "ready",
      value: { video: { force: true, provider: "video-compatible" }, transcribeAudio: false },
      revision: 3,
    }),
    subscribe: () => () => {},
    mutate: async () => true,
    set: async () => true,
  };
  const ctx = {
    configForms: { get: () => form },
    slots: {
      inject: (_name, factory) => factory(),
      register: (options, component) => {
        registrations.push({ options, component });
        return { dispose() {} };
      },
    },
    // The speech Remote is absent: the page must still render.
    inject: () => {},
    effect: (factory) => { factory(); },
  };
  return { ctx, registrations };
}

/** Render the settings page one level deep and return the tree. */
function renderPage(client) {
  const { ctx, registrations } = makeCtx();
  client.apply(ctx);
  const entry = registrations.find((candidate) => candidate.options.name === "settings.section");
  assert.ok(entry !== undefined, "the settings section registered");
  return entry.component({});
}

function walk(node, visit) {
  if (node === null || node === undefined) return;
  if (Array.isArray(node)) { node.forEach((child) => walk(child, visit)); return; }
  if (typeof node !== "object") return;
  visit(node);
  walk(node.children, visit);
}

function textOf(node) {
  if (node === null || node === undefined) return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (typeof node !== "object") return "";
  const children = node.children ?? [];
  return (Array.isArray(children) ? children : [children]).map(textOf).join("");
}

function findByClass(tree, className) {
  let found;
  walk(tree, (node) => {
    if (found === undefined && node.props?.className === className) found = node;
  });
  return found;
}

test("the Models region header carries a Refresh button, disabled while the first read is in flight", () => {
  const client = loadClient(() => new Promise(() => {}));
  const page = renderPage(client);
  const head = findByClass(page, "dwv-models-head");
  assert.ok(head !== undefined, "the Models header row exists");
  assert.match(textOf(head), /Models/);
  const buttons = [];
  walk(head, (node) => { if (node.type === "Button") buttons.push(node); });
  assert.equal(buttons.length, 1, "exactly one button in the header");
  const refresh = buttons[0];
  assert.equal(textOf(refresh), "Refresh");
  assert.equal(refresh.props.disabled, true, "disabled while the model read is in flight");
  assert.equal(typeof refresh.props.onClick, "function");
});

test("clicking Refresh re-reads the models route with the rescan flag", () => {
  const fetched = [];
  const client = loadClient((url, init) => {
    fetched.push({ url, init });
    return new Promise(() => {});
  });
  const page = renderPage(client);
  // The first read runs in an effect, which the stub does not fire.
  assert.equal(fetched.length, 0);
  const head = findByClass(page, "dwv-models-head");
  let refresh;
  walk(head, (node) => { if (node.type === "Button" && textOf(node) === "Refresh") refresh = node; });
  assert.ok(refresh !== undefined, "the Refresh button is in the header");
  refresh.props.onClick();
  assert.equal(fetched.length, 1, "one route read per click");
  assert.equal(fetched[0].url, "api/video-input/models?refresh=1");
  assert.equal(fetched[0].init?.method, "GET");
});