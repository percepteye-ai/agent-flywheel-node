// Every call gives back every descriptor it took, however it ends (the Python
// SDK's test_episodes_return_every_descriptor, in unison). tau3-po-agent,
// 2026-12-04: serve processes at 853 and 1,013 of 1,024 descriptors, then 96
// episodes died "Too many open files". An agent that gave up on a model call
// the gateway never answered left the relay holding both sockets for good.
import "./support/home.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { request } from "node:http";

import { createGatewayRelay } from "../src/gateway-relay.js";
import { AttachTransport, processGauges } from "../src/transport.js";

const countable = processGauges().open_fds !== undefined;

// A gateway that accepts every call and never answers, in ITS OWN process:
// only the relay's descriptors are counted here.
async function silentGateway() {
  const child = spawn(process.execPath, ["-e", `
    const net = require("node:net"); const held = [];
    const s = net.createServer((c) => held.push(c)).listen(0, "127.0.0.1",
      () => console.log(s.address().port));`], { stdio: ["ignore", "pipe", "inherit"] });
  const port = await new Promise((resolve) => child.stdout.once("data", (d) => resolve(Number(d))));
  return { url: `http://127.0.0.1:${port}/llm/v1`, close: () => child.kill("SIGKILL") };
}

async function settled(baseline, withinMs = 10_000) {
  const end = Date.now() + withinMs;
  for (;;) {
    const now = processGauges().open_fds;
    if (now <= baseline || Date.now() > end) return now;
    await new Promise((r) => setTimeout(r, 200));
  }
}

test("a call whose agent hung up is ended at the relay (mutation: no abort on close -> red)",
  { skip: !countable }, async () => {
    const gw = await silentGateway();
    const relay = createGatewayRelay();
    await relay.start();
    try {
      const url = relay.addressFor({ llmUrl: gw.url, deadlineTs: Date.now() / 1000 + 600 });
      const hangUp = () => new Promise((resolve) => {
        const r = request(`${url}/chat/completions`, { method: "POST", agent: false });
        r.on("error", () => resolve());
        r.end("{}");
        setTimeout(() => { r.destroy(); resolve(); }, 100);
      });
      await hangUp();                       // warm
      const baseline = await settled(processGauges().open_fds);
      for (let i = 0; i < 20; i++) await hangUp();
      const after = await settled(baseline);
      assert.ok(after <= baseline, `${after - baseline} descriptors held after 20 hung-up calls`);
    } finally {
      gw.close();
      // A relay still holding calls would never finish closing: bounded, so a
      // leak fails the assertion above instead of hanging the suite.
      await Promise.race([relay.close(), new Promise((r) => setTimeout(r, 2000).unref())]);
    }
  });

test("every beat carries the descriptor gauge (mutation: send no process -> red)", async () => {
  const sent = [];
  const client = { request: async (method, path, { jsonBody } = {}) => {
    sent.push(jsonBody); return { lease_expires_ts: Date.now() / 1000 + 60 };
  } };
  const tx = new AttachTransport(client, { agentId: "a1" });
  await tx.heartbeat({ rolloutId: "rl_1", leaseToken: "t" });
  const g = sent[0].process;
  assert.ok(g, "the beat carried no process gauge");
  if (countable) assert.ok(g.open_fds > 0);
  if (process.platform === "linux") assert.ok(g.fd_limit >= g.open_fds && g.threads >= 1);
});
