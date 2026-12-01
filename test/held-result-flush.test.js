/**
 * A RESULT THE CONTROL PLANE COULD NOT TAKE IS RESENT WITHIN SECONDS, whether
 * or not anything claims.
 *
 * A held result used to go out only in front of the next claim, which a
 * worker makes when a slot is free. With every slot busy on long rollouts, a
 * result that failed to send because the control plane was restarting for a
 * few seconds waited for one of those rollouts to finish -- past the deadline
 * of whoever was waiting for it, which then recorded the episode as lost while
 * the finished result sat on disk. The Python runner's `_flush_loop`.
 *
 * Mutation: never arm the flush (`markHeld` a no-op) -- red.
 */
import { testHome } from "./support/home.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LeaseLost, TransportError } from "../src/errors.js";
import { FLUSH_FIRST_MS, FLUSH_MAX_MS, createOutbox } from "../src/outbox.js";
import { createRolloutDriver } from "../src/rollout.js";

const ANSWERED = {
  success: true, messages: [{ role: "assistant", content: "the answer" }],
};
const down = () => new TransportError("HTTP 503: restarting", { statusCode: 503 });

describe("a held result is resent by the background flush", () => {
  it("lands within seconds with no further claim", async () => {
    const sent = [];
    let claims = 0;
    let refuse = true;
    const driver = createRolloutDriver({
      env: { PERCEPTEYE_HOME: testHome() },
      transport: {
        agentId: "a1",
        claim: async () => {
          claims += 1;
          return { rollouts: [{ rolloutId: "r1", turnInput: "w", leaseToken: "l" }] };
        },
        report: async (r) => {
          sent.push([r.rolloutId, Date.now()]);
          if (refuse) {
            refuse = false;
            throw down();
          }
        },
        abandon: async () => {},
        heartbeat: async () => {},
      },
      enqueue: async () => ({ enqueued: true }),
    });
    try {
      await driver.onSessionStart({ sessionKey: "s1" });
      assert.equal(await driver.onAgentEnd(ANSWERED, { sessionKey: "s1" }), null,
        "the first send was meant to fail");
      const started = Date.now();
      while (sent.length < 2 && Date.now() - started < 6_000) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.equal(sent.length, 2, "the held result was never resent without a claim");
      assert.ok(sent[1][1] - sent[0][1] < 4_500,
        `the held result waited ${sent[1][1] - sent[0][1]} ms to be resent`);
      assert.equal(claims, 1, "it took a claim to resend the held result");
    } finally {
      driver.stopTimers();
    }
  });
});

describe("the flush's schedule", () => {
  /** An outbox whose timers are recorded rather than run. */
  function scheduled(send) {
    const timers = [];
    const outbox = createOutbox({
      dir: mkdtempSync(join(tmpdir(), "percepteye-flush-")),
      send,
      flushScheduler: (callback, delayMs) => {
        const timer = { callback, delayMs };
        timers.push(timer);
        return timer;
      },
      flushCanceller: (timer) => { timer.cancelled = true; },
      random: () => 0.5,
    });
    return { outbox, timers };
  }

  it("starts at ~2 s, doubles while results stay held, and stops at 30 s", async () => {
    let fail = true;
    const { outbox, timers } = scheduled(async () => { if (fail) throw down(); });
    await outbox.deliver({ rolloutId: "r1", leaseToken: "l" }, { finalText: "x" });
    assert.deepEqual(timers.map((t) => t.delayMs), [FLUSH_FIRST_MS]);
    for (let i = 0; i < 8; i += 1) await timers.at(-1).callback();
    const delays = timers.map((t) => t.delayMs);
    assert.deepEqual(delays.slice(0, 5), [2_000, 4_000, 8_000, 16_000, 30_000]);
    assert.ok(delays.every((d) => d <= FLUSH_MAX_MS), `${delays}`);
    // Delivered: the backoff resets and nothing more is scheduled.
    fail = false;
    const before = timers.length;
    await timers.at(-1).callback();
    assert.equal(timers.length, before, "a flush that delivered everything re-armed");
  });

  it("arms one timer for many held results, not one each", async () => {
    const { outbox, timers } = scheduled(async () => { throw down(); });
    await outbox.deliver({ rolloutId: "r1", leaseToken: "l" }, { finalText: "x" });
    await outbox.deliver({ rolloutId: "r2", leaseToken: "l" }, { finalText: "y" });
    assert.equal(timers.length, 1);
  });

  it("is not armed for a refusal resending cannot change", async () => {
    const { outbox, timers } = scheduled(async () => {
      throw new LeaseLost("HTTP 410: lease lost");
    });
    await outbox.deliver({ rolloutId: "r1", leaseToken: "l" }, { finalText: "x" });
    assert.deepEqual(timers, []);
  });

  it("stop() cancels the pending flush", async () => {
    const { outbox, timers } = scheduled(async () => { throw down(); });
    await outbox.deliver({ rolloutId: "r1", leaseToken: "l" }, { finalText: "x" });
    outbox.stop();
    assert.equal(timers[0].cancelled, true);
  });
});
