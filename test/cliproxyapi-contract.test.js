import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { LlmAdapter } from "@deepseek-ai/dsh-llm";
import { apply } from "../index.js";

const reasoningFields = [
  "reasoning_content",
  "reasoning",
  "reasoning_text",
  "reasoning_details",
  "reasoning_opaque",
];

const SIX_IDS = [
  "kimi-coding/k2.8",
  "kimi-coding/k3.1-pro",
  "kimi-coding/k3.1-pro-highspeed",
  "kimi-coding/k3.2-flash",
  "kimi-payg/k3.1-pro",
  "kimi-payg/k3.1-pro-highspeed",
];
const SIX_KEYS = SIX_IDS.map((id) => `cliproxyapi:${id}`);
const ALL_BACKEND_IDS = [...SIX_IDS, "zai-coding/glm-5.4", "zai-payg/glm-5.3-flash", "kimi-coding/non-video"].sort();
const VIDEO_BYTES = Buffer.concat([Buffer.from("ftypisom"), Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x00, 0x7f])]);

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
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function cliProxyBackend(t) {
  const requests = [];
  const { server, baseURL } = await listen((req, res) => {
    if (req.url === "/v1/models") {
      requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization });
      return json(res, {
        object: "list",
        data: ALL_BACKEND_IDS.map((id) => ({
          id,
          object: "model",
          created: 1700000000,
          owned_by: "cliproxyapi",
        })),
      });
    }
    if (req.url === "/v1/chat/completions") {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        requests.push({
          method: req.method,
          url: req.url,
          authorization: req.headers.authorization,
          body: JSON.parse(body),
        });
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        const events = [
          { id: "chatcmpl-1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "OCV-" }, finish_reason: null }] },
          { id: "chatcmpl-1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "7319" }, finish_reason: null }] },
          { id: "chatcmpl-1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 42, completion_tokens: 3 } },
        ];
        const first = `data: ${JSON.stringify(events[0])}\n\n`;
        const rest = events.slice(1).map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n";
        res.write(first.slice(0, 19));
        setTimeout(() => {
          res.write(first.slice(19));
          res.end(rest);
        }, 5);
      });
      return;
    }
    res.writeHead(404).end();
  });
  t.after(() => close(server));
  return { requests, baseURL };
}

function mountPlugin({ baseURL, config = {} }) {
  let adapter;
  let adapterIds;
  const registeredTools = [];
  const credentialRefs = [];
  const savedImages = [];
  let imageSeq = 0;

  const llmService = {
    listConfigurableProviders: () => [
      {
        provider: "cliproxyapi",
        displayName: "CLIProxyAPI",
        settingsNs: "llm-pi-ai",
        settingsPath: ["providers", "cliproxyapi"],
      },
      {
        provider: "llama-swap",
        displayName: "llama-swap",
        settingsNs: "llm-pi-ai",
        settingsPath: ["providers", "llama-swap"],
      },
    ],
    resolveModelInfo: async (provider, model) => ({
      provider,
      id: model,
      name: model,
      inputModalities: ["text", "image"],
      inputModalities: ["text", "image"],
      reasoning: { efforts: [{ id: "high", name: "High" }] },
    }),
  };
  const attachmentsService = {
    saveImage: async ({ data, mediaType }) => {
      imageSeq += 1;
      savedImages.push(data.length);
      return {
        attachmentId: `att-${imageSeq}`,
        mediaType: mediaType ?? "image/jpeg",
        bytes: data.length,
      };
    },
  };
  const ictx = {
    get: (name) => ctx.get(name),
    llm: {
      ...llmService,
      registerAdapter: (ids, registered) => {
        adapterIds = ids;
        adapter = registered;
      },
    },
    tools: { register: (tool) => registeredTools.push(tool) },
    connection: { fetch: { register: () => undefined } },
  };
  const ctx = {
    get: (name) => {
      if (name === "settings") {
        return {
          describe: () => [
            {
              ns: "llm-pi-ai",
              value: {
                providers: {
                  cliproxyapi: { baseURL, apiKeyEnv: "CLIPROXYAPI_API_KEY" },
                  "llama-swap": { baseURL: "http://127.0.0.1:1/v1", apiKey: "not-needed" },
                },
              },
            },
          ],
        };
      }
      if (name === "llm") return llmService;
      if (name === "attachments") return attachmentsService;
      if (name === "credentials") {
        return {
          resolve: async (ref) => {
            credentialRefs.push(ref);
            return ref === "CLIPROXYAPI_API_KEY" ? { value: "test-cliproxy-token" } : undefined;
          },
        };
      }
      return undefined;
    },
    inject: (_services, callback) => callback(ictx),
    tools: { register: (tool) => registeredTools.push(tool) },
  };

  apply(ctx, config);
  return {
    adapter: () => adapter,
    adapterIds: () => adapterIds,
    tools: registeredTools,
    credentialRefs,
    savedImages,
  };
}

async function collect(iterable) {
  const chunks = [];
  for await (const chunk of iterable) chunks.push(chunk);
  return chunks;
}

test("plain CLIProxyAPI /v1/models never invents video capabilities and never forces a whole origin", async (t) => {
  const backend = await cliProxyBackend(t);

  for (const video of [
    { enabled: true, force: true, forceModels: [] },
    { enabled: true, force: true },
  ]) {
    const mounted = mountPlugin({ baseURL: backend.baseURL, config: { video } });
    assert.deepEqual(mounted.adapterIds(), ["video-compatible"]);
    assert.deepEqual(await mounted.adapter().listModels("video-compatible"), []);
    const described = await mounted.adapter().describeOrigins();
    assert.equal(described.origins.length, 1, "only the OpenAI-compatible provider with baseURL is auto-detected");
    assert.equal(described.origins[0].provider, "cliproxyapi");
    assert.equal(described.origins[0].baseURL, backend.baseURL);
    assert.equal(described.origins[0].force, false, "origin-wide force is not enabled");
  }
});

test("video.force gates forceModels and only the exact allowlist advertises video", async (t) => {
  const backend = await cliProxyBackend(t);

  const allowed = mountPlugin({
    baseURL: backend.baseURL,
    config: { video: { enabled: true, force: true, forceModels: SIX_KEYS } },
  });
  assert.ok(allowed.adapter() instanceof LlmAdapter, "adapter inherits the rc.4 LlmAdapter class");
  assert.equal(allowed.adapter().constructor === LlmAdapter, false, "adapter is the plugin subclass");

  const models = await allowed.adapter().listModels("video-compatible");
  assert.deepEqual(models.map((m) => m.id).sort(), SIX_IDS);
  for (const model of models) {
    assert.ok(model.inputModalities.includes("video"), `${model.id} advertises video through forceModels`);
  }
  assert.equal(allowed.adapter().acceptsVideo("zai-coding/glm-5.4"), false);
  assert.equal(allowed.adapter().acceptsVideo("kimi-coding/k3.2-flash"), true);

  const disallowed = mountPlugin({
    baseURL: backend.baseURL,
    config: { video: { enabled: true, force: false, forceModels: SIX_KEYS } },
  });
  assert.deepEqual(await disallowed.adapter().listModels("video-compatible"), [], "ticks are inert while video.force is false");
});

test("tool media becomes a subsequent user video_url part with exact bytes, fps and max_frames and mock SSE streams", async (t) => {
  const backend = await cliProxyBackend(t);
  const mounted = mountPlugin({
    baseURL: backend.baseURL,
    config: { video: { enabled: true, force: true, forceModels: SIX_KEYS } },
  });
  const adapter = mounted.adapter();
  await adapter.listModels("video-compatible");

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "video-contract-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const clip = path.join(dir, "clip.mp4");
  await fs.writeFile(clip, VIDEO_BYTES);

  const chunks = await collect(adapter.stream({
    model: "kimi-coding/k3.1-pro",
    messages: [
      {
        role: "assistant",
        content: [{ type: "tool-call", id: "call_video_1", name: "watch_video", arguments: JSON.stringify({ path: clip }) }],
      },
      {
        role: "tool",
        toolCallId: "call_video_1",
        content: [
          { type: "text", text: "WATCHED clip.mp4 | mode=video (whole file)" },
          { type: "video", path: clip, mediaType: "video/mp4", fps: 4, maxFrames: 7 },
        ],
      },
      { role: "user", content: [{ type: "text", text: "Read the token in the attached video" }] },
    ],
    signal: AbortSignal.timeout(15000),
  }));

  const text = chunks.filter((c) => c.type === "text-delta").map((c) => c.text).join("");
  assert.equal(text, "OCV-7319", "mock SSE text deltas reassemble across split TCP chunks");
  assert.ok(chunks.some((c) => c.type === "finish" && c.reason.kind === "stop"), "SSE stream reaches finish stop");
  assert.ok(chunks.some((c) => c.type === "usage" && c.usage.totalTokens === 45), "SSE usage is surfaced");

  const chatRequests = backend.requests.filter((r) => r.url === "/v1/chat/completions");
  assert.equal(chatRequests.length, 1);
  const sent = chatRequests[0];
  assert.equal(sent.authorization, "Bearer test-cliproxy-token");
  assert.ok(mounted.credentialRefs.includes("CLIPROXYAPI_API_KEY"));
  assert.equal(sent.body.model, "kimi-coding/k3.1-pro");

  const toolIndex = sent.body.messages.findIndex((m) => m.role === "tool");
  assert.ok(toolIndex >= 0, "tool result message is present");
  const toolMessage = sent.body.messages[toolIndex];
  assert.equal(toolMessage.tool_call_id, "call_video_1");
  assert.equal(typeof toolMessage.content, "string", "tool message content stays plain text");
  assert.ok(toolMessage.content.includes("WATCHED"));

  const videoIndices = sent.body.messages
    .map((m, i) => ({ m, i }))
    .filter(({ m }) => Array.isArray(m.content) && m.content.some((p) => p.type === "video_url"))
    .map(({ i }) => i);
  assert.equal(videoIndices.length, 1, "exactly one user message carries inline video");
  const videoIndex = videoIndices[0];
  assert.ok(videoIndex > toolIndex, "video is lifted out of the tool message into a subsequent message");
  assert.equal(sent.body.messages[videoIndex].role, "user");

  const parts = sent.body.messages[videoIndex].content;
  const videoPart = parts.find((p) => p.type === "video_url");
  const expectedUrl = `data:video/mp4;base64,${VIDEO_BYTES.toString("base64")}`;
  assert.equal(videoPart.video_url.url, expectedUrl, "exact base64 bytes reach the wire as video_url");
  assert.equal(videoPart.fps, 4);
  assert.equal(videoPart.max_frames, 7);
});

test("reasoning aliases, replay signatures, and tool-call history keep their wire representation", async (t) => {
  const cases = [
    ["reasoning_content", "check the state, "],
    ["reasoning", "check the state, "],
    ["reasoning_text", "check the state, "],
  ];
  for (const [field, text] of cases) {
    await t.test(field, async (t) => {
      const requests = [];
      const deltas = [
        { [field]: text, ...(field === "reasoning_content" ? { reasoning: "duplicate alias", reasoning_text: "another duplicate" } : {}) },
        { [field]: "then call", content: "answer" },
        { tool_calls: [{ index: 0, id: "call_reason_1", type: "function", function: { name: "read_file", arguments: '{"path":"a.txt"}' } }] },
      ];
      if (field === "reasoning_text") deltas[0].reasoning_opaque = "opaque-test-token";
      const { server, baseURL } = await listen((req, res) => {
        if (req.url === "/v1/models") return json(res, { data: ALL_BACKEND_IDS.map((id) => ({ id })) });
        if (req.url !== "/v1/chat/completions") return res.writeHead(404).end();
        let body = "";
        req.on("data", (chunk) => { body += chunk; });
        req.on("end", () => {
          requests.push(JSON.parse(body));
          res.writeHead(200, { "content-type": "text/event-stream" });
          for (const delta of deltas) res.write(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`);
          res.end(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`);
        });
      });
      t.after(() => close(server));
      const mounted = mountPlugin({ baseURL, config: { video: { enabled: true, force: true, forceModels: SIX_KEYS } } });
      const adapter = mounted.adapter();
      await adapter.listModels("video-compatible");
      const chunks = await collect(adapter.stream({ model: "kimi-coding/k3.1-pro", messages: [] }));
      const reasoning = chunks.filter((chunk) => chunk.type === "reasoning-delta").map((chunk) => chunk.text).join("");
      assert.equal(reasoning, "check the state, then call", "the first non-empty alias wins");
      const end = chunks.find((chunk) => chunk.type === "block-end" && chunk.block.type === "reasoning");
      assert.equal(end.block.text, reasoning);
      const replay = chunks.find((chunk) => chunk.type === "finish")?.replayState;
      const metadata = replay?.blocks?.find((block) => block.type === "reasoning");
      assert.ok(metadata, "reasoning retains its protocol replay field/signature");
      assert.equal(chunks.filter((chunk) => chunk.type === "text-delta").map((chunk) => chunk.text).join(""), "answer");
      const assistant = {
        role: "assistant",
        content: chunks.filter((chunk) => chunk.type === "block-end").map((chunk) => chunk.block),
        source: { replayState: replay },
      };
      await collect(adapter.stream({
        model: "kimi-coding/k3.1-pro",
        messages: [assistant, { role: "tool", toolCallId: "call_reason_1", content: [{ type: "text", text: "tool result" }] }],
      }));
      const sent = requests.at(-1).messages[0];
      assert.equal(sent.role, "assistant");
      assert.equal(sent.content, "answer");
      assert.equal(sent.tool_calls[0].id, "call_reason_1");
      assert.equal(requests.at(-1).messages[1].tool_call_id, "call_reason_1");
      if (field === "reasoning_text") {
        assert.equal(sent.reasoning_opaque, "opaque-test-token");
        assert.equal(sent.reasoning_text, reasoning);
        assert.equal(sent.reasoning_content, "");
      } else {
        assert.equal(sent[field], reasoning);
      }
      for (const other of reasoningFields.filter((name) => name !== field && name !== "reasoning_opaque")) {
        assert.ok(!(other in sent) || sent[other] === "", `unexpected duplicate ${other}`);
      }
    });
  }
});

test("structured reasoning_details and empty tool-only reasoning survive the next request", async (t) => {
  const details = [{ type: "reasoning.encrypted", id: "rs_test", data: "encrypted-test-data" }];
  const requests = [];
  const { server, baseURL } = await listen((req, res) => {
    if (req.url === "/v1/models") return json(res, { data: [{ id: "kimi-coding/k3.1-pro" }] });
    if (req.url !== "/v1/chat/completions") return res.writeHead(404).end();
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      requests.push(JSON.parse(body));
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const delta of [
        { reasoning_details: details },
        { tool_calls: [{ index: 0, id: "call_only", function: { name: "bash", arguments: "{}" } }] },
      ]) res.write(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`);
      res.end(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`);
    });
  });
  t.after(() => close(server));
  const mounted = mountPlugin({ baseURL, config: { video: { enabled: true, force: true, forceModels: SIX_KEYS } } });
  const adapter = mounted.adapter();
  const chunks = await collect(adapter.stream({ model: "kimi-coding/k3.1-pro", messages: [] }));
  const replay = chunks.find((chunk) => chunk.type === "finish").replayState;
  assert.ok(chunks.some((chunk) => chunk.type === "block-start" && chunk.blockType === "reasoning"));
  assert.equal(chunks.some((chunk) => chunk.type === "text-delta"), false);
  const assistant = {
    role: "assistant",
    content: chunks.filter((chunk) => chunk.type === "block-end").map((chunk) => chunk.block),
    source: { replayState: replay },
  };
  await collect(adapter.stream({
    model: "kimi-coding/k3.1-pro",
    messages: [assistant, { role: "tool", toolCallId: "call_only", content: [{ type: "text", text: "done" }] }],
  }));
  const sent = requests.at(-1).messages[0];
  assert.deepEqual(sent.reasoning_details, details);
  assert.equal(sent.reasoning_content, "");
  assert.equal(sent.tool_calls[0].id, "call_only");
  assert.equal(requests.at(-1).messages[1].tool_call_id, "call_only");
});

test("a response without reasoning emits no Think content or fabricated replay reasoning", async (t) => {
  const backend = await cliProxyBackend(t);
  const mounted = mountPlugin({ baseURL: backend.baseURL, config: { video: { enabled: true, force: true, forceModels: SIX_KEYS } } });
  const chunks = await collect(mounted.adapter().stream({ model: "kimi-coding/k3.1-pro", messages: [] }));
  assert.equal(chunks.some((chunk) => chunk.type === "reasoning-delta"), false);
  assert.equal(chunks.filter((chunk) => chunk.type === "block-end").some((chunk) => chunk.block.type === "reasoning"), false);
  const replay = chunks.find((chunk) => chunk.type === "finish").replayState;
  assert.equal(replay.blocks.some((block) => block.type === "reasoning"), false);
  const sent = backend.requests.find((request) => request.url === "/v1/chat/completions").body;
  assert.equal(sent.messages.length, 0);
});
