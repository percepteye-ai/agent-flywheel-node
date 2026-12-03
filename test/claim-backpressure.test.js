/**
 * A CLAIM ANSWERED 429 IS BACKPRESSURE: no work now, come back after the
 * server's backoff.
 *
 * Mission Control holds an agent's running episodes at what the serving
 * model's live load allows (`serving_backpressure`, 2026-12-03: τ³ af741d33
 * claimed 48 episodes against a KV pool measured for 32) and answers a claim
 * over that width 429 with a jittered `Retry-After` and the exact window as
 * `detail.poll_after_ms`. Before 0.6.2 the client slept inside the claim and
 * retried it in place. Python's `test_a_claim_answered_429_backs_off_without_braking`.
 */
import "./support/home.js";
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { ControlPlaneClient } from "../src/http.js";
import { AttachTransport } from "../src/transport.js";

function transport(answers, calls = []) {
  const queue = [...answers];
  const client = new ControlPlaneClient("https://cp.test", "pefw_k", {
    fetchImpl: async () => {
      calls.push(1);
      const [status, body, headers] = queue.shift();
      return new Response(body, { status, headers });
    },
  });
  return new AttachTransport(client, { agentId: "a1" });
}

const ROLLOUT = {
  rollout_id: "rl_1", turn_input: "x", llm_url: "http://g", api_key: "k",
  artifacts_dir: "rollouts/rl_1", deadline_ts: Date.now() / 1000 + 600, lease_token: "lt",
};

describe("a claim answered 429", () => {
  it("is an empty batch with the server's window, at once", async () => {
    const calls = [];
    const t = transport([[429, JSON.stringify(
      { detail: { error: "serving_at_width", poll_after_ms: 3250 } }),
      { "retry-after": "4", "content-type": "application/json" }]], calls);
    const started = Date.now();
    assert.deepEqual(await t.claim(8), { rollouts: [], pollAfterMs: 3250 });
    assert.equal(calls.length, 1);
    assert.ok(Date.now() - started < 1000);
  });

  it("falls back to Retry-After, capped as every backoff is", async () => {
    const t = transport([[429, "slow down", { "retry-after": "3600" }]]);
    assert.deepEqual(await t.claim(1), { rollouts: [], pollAfterMs: 8000 });
  });

  it("leaves later work claimed as ever", async () => {
    const t = transport([
      [429, "{}", { "retry-after": "1" }],
      [200, JSON.stringify({ rollouts: [ROLLOUT], poll_after_ms: 1000 })],
    ]);
    assert.deepEqual(await t.claim(1), { rollouts: [], pollAfterMs: 1000 });
    const { rollouts } = await t.claim(1);
    assert.deepEqual(rollouts.map((r) => r.rolloutId), ["rl_1"]);
  });
});
