// test/video-inline.test.js — local-video inlining (data URL) checks.
// Run with: node --test test/
//
// A backend that is not on this machine cannot read a local path, so the
// adapter must inline a local video file as a base64 `data:` URL. These tests
// drive the adapter against a throwaway OpenAI-compatible server and inspect
// the chat-completions body it actually sends.

import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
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
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function catalog(models) {
  return { object: "list", data: models };
}

function videoModel(id) {
  return { id, name: id, architecture: { input_modalities: ["text", "image", "video"] } };
}

function chatStream(res) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\n`);
  res.write("data: [DONE]\n\n");
  res.end();
}

function adapterFor(config = {}, getAttachments = () => undefined) {
  return createVideoAdapter({
    LlmAdapter: StubAdapter,
    LlmError: StubError,
    attributionHeaders: () => ({ "x-attribution": "test" }),
    getAttachments,
    config: { providerId: "video-compatible", ...config },
  });
}

async function collect(iterable) {
  const chunks = [];
  for await (const chunk of iterable) chunks.push(chunk);
  return chunks;
}

/** A stub backend that records every chat-completions body it receives. */
async function backendWithSeen(t) {
  const seen = [];
  const server = await listen((req, res) => {
    if (req.url === "/v1/models") return json(res, catalog([videoModel("Qwen4-35B-A3B")]));
    if (req.url === "/v1/chat/completions") {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        seen.push(JSON.parse(body));
        chatStream(res);
      });
      return;
    }
    res.writeHead(404).end();
  });
  t.after(() => close(server.server));
  return { seen, baseURL: server.baseURL };
}

async function tmpDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "video-inline-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

const VIDEO_BYTES = Buffer.concat([Buffer.from("ftypisom"), Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x00, 0x7f])]);

function dataUrlParts(body) {
  const content = body.messages.at(-1).content;
  const parts = typeof content === "string" ? [{ type: "text", text: content }] : content;
  return parts;
}

test("inline a local video file as a data URL, keeping fps and max_frames", async (t) => {
  const dir = await tmpDir(t);
  const file = path.join(dir, "clip.mp4");
  await fs.writeFile(file, VIDEO_BYTES);
  const { seen, baseURL } = await backendWithSeen(t);
  const adapter = adapterFor({ baseURL });
  await adapter.listModels("video-compatible");

  await collect(adapter.stream({
    model: "Qwen4-35B-A3B",
    messages: [{ role: "user", content: [
      { type: "text", text: "watch" },
      { type: "video", path: file, mediaType: "video/mp4", fps: 2, maxFrames: 16 },
    ] }],
  }));

  const parts = dataUrlParts(seen[0]);
  const video = parts.find((part) => part.type === "video_url");
  assert.ok(video, "a video_url part is sent");
  assert.ok(video.video_url.url.startsWith("data:video/mp4;base64,"), `declared MIME leads the data URL, got ${video.video_url.url.slice(0, 40)}`);
  assert.ok(Buffer.from(video.video_url.url.slice(video.video_url.url.indexOf(",") + 1), "base64").equals(VIDEO_BYTES), "the file bytes survive the round trip");
  assert.equal(video.fps, 2);
  assert.equal(video.max_frames, 16);
});

test("pass http(s) and data URLs through untouched", async (t) => {
  const { seen, baseURL } = await backendWithSeen(t);
  const adapter = adapterFor({ baseURL });
  await adapter.listModels("video-compatible");

  await collect(adapter.stream({
    model: "Qwen4-35B-A3B",
    messages: [{ role: "user", content: [
      { type: "video", url: "https://example.com/a.mp4" },
      { type: "video", url: "data:video/webm;base64,AAAA" },
    ] }],
  }));

  const videos = dataUrlParts(seen[0]).filter((part) => part.type === "video_url");
  assert.deepEqual(videos.map((part) => part.video_url.url), ["https://example.com/a.mp4", "data:video/webm;base64,AAAA"]);
});

test("inline a file:// URL and fall back to the extension MIME", async (t) => {
  const dir = await tmpDir(t);
  const file = path.join(dir, "clip.webm");
  await fs.writeFile(file, VIDEO_BYTES);
  const { seen, baseURL } = await backendWithSeen(t);
  const adapter = adapterFor({ baseURL });
  await adapter.listModels("video-compatible");

  await collect(adapter.stream({
    model: "Qwen4-35B-A3B",
    messages: [{ role: "user", content: [{ type: "video", path: `file://${file}` }] }],
  }));

  const video = dataUrlParts(seen[0]).find((part) => part.type === "video_url");
  assert.ok(video.video_url.url.startsWith("data:video/webm;base64,"), "unknown mediaType falls back to the extension's MIME");
});

test("degrade to a text part when the file is missing", async (t) => {
  const dir = await tmpDir(t);
  const { seen, baseURL } = await backendWithSeen(t);
  const adapter = adapterFor({ baseURL });
  await adapter.listModels("video-compatible");

  await collect(adapter.stream({
    model: "Qwen4-35B-A3B",
    messages: [{ role: "user", content: [
      { type: "text", text: "watch" },
      { type: "video", path: path.join(dir, "nope.mp4") },
    ] }],
  }));

  const parts = dataUrlParts(seen[0]);
  assert.equal(parts.find((part) => part.type === "video_url"), undefined, "no video_url part is sent for a missing file");
  assert.ok(parts.some((part) => part.text?.includes("[video attachment could not be sent: cannot read")), "the failure is explained in-band");
});

test("degrade to a text part when the file is over the inline cap", async (t) => {
  const dir = await tmpDir(t);
  const file = path.join(dir, "big.mp4");
  await fs.writeFile(file, VIDEO_BYTES);
  const { seen, baseURL } = await backendWithSeen(t);
  const adapter = adapterFor({ baseURL, maxBytes: 4 });
  await adapter.listModels("video-compatible");

  await collect(adapter.stream({
    model: "Qwen4-35B-A3B",
    messages: [{ role: "user", content: [{ type: "video", path: file }] }],
  }));

  const parts = dataUrlParts(seen[0]);
  assert.equal(parts.find((part) => part.type === "video_url"), undefined, "oversized files are not inlined");
  assert.ok(parts.some((part) => part.text?.includes("over the 0 MiB inline cap")), "the cap is named in-band");
});

test("resolve a durable attachment ref through the attachments service", async (t) => {
  const dir = await tmpDir(t);
  const file = path.join(dir, "dropped.mp4");
  await fs.writeFile(file, VIDEO_BYTES);
  const { seen, baseURL } = await backendWithSeen(t);
  const adapter = adapterFor({ baseURL }, () => ({
    videoHostPath: () => undefined,
    fileHostPath: () => file,
  }));
  await adapter.listModels("video-compatible");

  await collect(adapter.stream({
    model: "Qwen4-35B-A3B",
    messages: [{ role: "user", content: [{ type: "video", attachment: { attachmentId: "a-1", mediaType: "video/mp4" } }] }],
  }));

  const video = dataUrlParts(seen[0]).find((part) => part.type === "video_url");
  assert.ok(video.video_url.url.startsWith("data:video/mp4;base64,"), "the attachment ref resolves to an inlined video");
});