// A rollout's model calls ride out a Mission Control restart (the Python
// SDK's test_gateway_relay, in unison). Mission Control, 2026-12-01: a backend
// deploy took the gateway down for seconds and every agent call in flight
// got the edge's 502, losing the episode. The lane hands the agent a local
// relay that retries ONLY what says Mission Control is not there.
import "./support/home.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";

import { createGatewayRelay, missionControlAbsent } from "../src/gateway-relay.js";

const OK = [200, "application/json", '{"choices": []}'];
const EDGE_502 = [502, "text/html", "<html><h1>502 Bad Gateway</h1></html>"];
const MC_502 = [502, "application/json", '{"detail": {"error": "upstream_unreachable"}}'];

async function upstream(script, port = 0) {
  const hits = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    hits.push({ path: req.url, body: Buffer.concat(chunks).toString(), auth: req.headers.authorization });
    const [status, type, data] = script.length > 1 ? script.shift() : script[0];
    if (status === "sse") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const piece of data) res.write(piece);
      res.end();
      return;
    }
    res.writeHead(status, { "content-type": type, "content-length": Buffer.byteLength(data) });
    res.end(data);
  });
  await new Promise((r) => server.listen(port, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}/api/flywheel/v1/rollouts/rl_x`;
  return { url, hits, close: () => new Promise((r) => server.close(() => r())) };
}

async function post(url) {
  const res = await fetch(url, {
    method: "POST", body: '{"model": "policy"}',
    headers: { "content-type": "application/json", authorization: "Bearer rk" },
  });
  return { status: res.status, body: await res.text() };
}

async function relayFor(up, opts = {}) {
  const relay = createGatewayRelay({ restartWindowMs: 5_000, env: {}, ...opts });
  await relay.start();
  const rollout = { llmUrl: up.url, deadlineTs: opts.deadlineTs ?? Date.now() / 1000 + 60 };
  return { relay, rollout, address: relay.addressFor(rollout, opts.isLive ?? (() => true)) };
}

test("a call reaches the gateway unchanged, the hosted route too", async () => {
  const up = await upstream([OK]);
  const { relay, address } = await relayFor(up);
  try {
    assert.ok(address.startsWith("http://127.0.0.1:"));
    assert.deepEqual(await post(`${address}/chat/completions?x=1`), { status: 200, body: '{"choices": []}' });
    assert.equal(up.hits[0].path, "/api/flywheel/v1/rollouts/rl_x/chat/completions?x=1");
    assert.equal(up.hits[0].body, '{"model": "policy"}');
    assert.equal(up.hits[0].auth, "Bearer rk");
    assert.equal((await post(`${address}/hosted/openai/chat/completions`)).status, 200);
  } finally { await relay.close(); await up.close(); }
});

test("the edge's 502 while Mission Control restarts is retried", async () => {
  // Mutation: relay the first answer whatever it is -> red.
  const up = await upstream([EDGE_502, EDGE_502, OK]);
  const { relay, address } = await relayFor(up, { sleep: () => Promise.resolve() });
  try {
    assert.equal((await post(`${address}/chat/completions`)).status, 200);
    assert.equal(up.hits.length, 3);
  } finally { await relay.close(); await up.close(); }
});

test("a gateway not listening yet is waited for", async () => {
  // Mutation: no retry on a refused connection -> red.
  const probe = await upstream([OK]);
  const port = Number(new URL(probe.url).port);
  await probe.close();
  const relay = createGatewayRelay({ restartWindowMs: 5_000, env: {} });
  await relay.start();
  const address = relay.addressFor({ llmUrl: probe.url, deadlineTs: Date.now() / 1000 + 60 });
  const back = new Promise((resolve) => {
    setTimeout(() => resolve(upstream([OK], port)), 800);
  });
  try {
    assert.equal((await post(`${address}/chat/completions`)).status, 200);
  } finally { await relay.close(); await (await back).close(); }
});

test("Mission Control's own refusal is relayed at once", async () => {
  // Mutation: retry every 502 -> red (more than one hit).
  const up = await upstream([MC_502, OK]);
  const { relay, address } = await relayFor(up);
  try {
    const out = await post(`${address}/chat/completions`);
    assert.equal(out.status, 502);
    assert.equal(JSON.parse(out.body).detail.error, "upstream_unreachable");
    assert.equal(up.hits.length, 1);
  } finally { await relay.close(); await up.close(); }
});

test("a stream reaches the agent whole", async () => {
  const up = await upstream([["sse", "", ["data: a\n\n", "data: b\n\n", "data: [DONE]\n\n"]]]);
  const { relay, address } = await relayFor(up);
  try {
    const out = await post(`${address}/chat/completions`);
    assert.equal(out.body, "data: a\n\ndata: b\n\ndata: [DONE]\n\n");
  } finally { await relay.close(); await up.close(); }
});

test("the retry stops at the window and at the rollout's deadline", async () => {
  // Mutation: retry without a bound -> red (hangs).
  const up = await upstream([EDGE_502]);
  const { relay, address } = await relayFor(up, { restartWindowMs: 1_000 });
  try {
    assert.equal((await post(`${address}/c`)).status, 502);
    const past = relay.addressFor({ llmUrl: up.url, deadlineTs: Date.now() / 1000 - 1 });
    const hits = up.hits.length;
    assert.equal((await post(`${past}/c`)).status, 502);
    assert.equal(up.hits.length, hits + 1);
  } finally { await relay.close(); await up.close(); }
});

test("a rollout no longer in flight is not relayed", async () => {
  const up = await upstream([OK]);
  let live = true;
  const { relay, address } = await relayFor(up, { isLive: () => live });
  try {
    assert.equal((await post(`${address}/c`)).status, 200);
    live = false;
    const out = await post(`${address}/c`);
    assert.equal(out.status, 404);
    assert.equal(JSON.parse(out.body).error, "relay_route_unknown");
  } finally { await relay.close(); await up.close(); }
});

test("switched off, unstarted or behind a proxy, the direct address is used", async () => {
  const rollout = { llmUrl: "https://mc.example/api/r/rl_x" };
  const off = createGatewayRelay({ env: { PERCEPTEYE_GATEWAY_RELAY: "0" } });
  await off.start();
  assert.equal(off.addressFor(rollout), rollout.llmUrl);
  assert.equal(createGatewayRelay({ env: {} }).addressFor(rollout), rollout.llmUrl);
  const proxied = createGatewayRelay({ env: { HTTPS_PROXY: "http://proxy.corp:3128" } });
  await proxied.start();
  assert.equal(proxied.addressFor(rollout), rollout.llmUrl);
  await off.close(); await proxied.close();
});

test("Mission Control's JSON is never read as its absence", () => {
  assert.equal(missionControlAbsent(502, Buffer.from(EDGE_502[2]), "text/html"), true);
  assert.equal(missionControlAbsent(502, Buffer.from(MC_502[2]), "application/json"), false);
  assert.equal(missionControlAbsent(500, Buffer.from("x"), "text/html"), false);
});

test("an agent that hangs up first costs nothing: no error escapes, the relay serves on", async () => {
  // The episode's own call timeout fires before a slow gateway answers; the
  // relay then writes to a closed socket (the Python SDK's
  // test_an_agent_that_hangs_up_first..., in unison).
  const slow = createServer((req, res) => {
    setTimeout(() => {
      try { res.writeHead(200, { "content-type": "application/json" }); res.end("x".repeat(65536)); } catch { /* */ }
    }, 300);
  });
  await new Promise((r) => slow.listen(0, "127.0.0.1", r));
  const up = { url: `http://127.0.0.1:${slow.address().port}/api/flywheel/v1/rollouts/rl_x` };
  const { relay, address } = await relayFor(up);
  const escaped = [];
  const onErr = (e) => escaped.push(e);
  process.on("uncaughtException", onErr);
  const logged = [];
  const origErr = console.error, origWarn = console.warn;
  console.error = (...a) => logged.push(a.join(" "));
  console.warn = (...a) => logged.push(a.join(" "));
  try {
    const ctl = new AbortController();
    const call = fetch(`${address}/chat/completions`, { method: "POST", body: "{}", signal: ctl.signal });
    setTimeout(() => ctl.abort(), 100);
    await assert.rejects(call);
    await new Promise((r) => setTimeout(r, 600));
    assert.deepEqual(escaped, []);
    assert.ok(logged.every((l) => !/EPIPE|ECONNRESET|Error/.test(l)), logged.join("\n"));
  } finally {
    console.error = origErr; console.warn = origWarn;
    process.off("uncaughtException", onErr);
    relay.close?.();
    await new Promise((r) => slow.close(() => r()));
  }
});
