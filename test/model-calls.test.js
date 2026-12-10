import { testEnv } from "./support/home.js";
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { answered, createModelCallCounter } from "../src/model-calls.js";
import {
  createRolloutDriver, registerRolloutDriver,
} from "../src/rollout.js";
import { rolloutOutputToWire } from "../src/wire.js";

function completed(runId, callId, sessionKey) {
  return { runId, callId, sessionKey, outcome: "completed" };
}

describe("independent model-call accounting", () => {
  it("counts exact host call ids only inside the claimed lifecycle", () => {
    const counter = createModelCallCounter();
    assert.equal(counter.observeStarted({ runId: "before", callId: "c0" }), false);
    assert.equal(counter.begin("session-1"), true);
    assert.equal(counter.observeStarted({
      runId: "run-1", callId: "c1", sessionKey: "session-1",
    }), true);
    assert.equal(counter.observeEnded(completed("run-1", "c1", "session-1")), true);
    assert.equal(counter.observeStarted({
      runId: "run-1", callId: "c2", sessionKey: "session-1",
    }), true);
    assert.equal(counter.observeEnded(completed("run-1", "c2", "session-1")), true);
    assert.deepEqual(
      counter.finish("session-1", { runId: "run-1" }),
      { count: 2, reason: null },
    );
  });

  it("never turns absent observation into an asserted zero", () => {
    const counter = createModelCallCounter();
    counter.begin("session-1");
    const result = counter.finish("session-1", { runId: "run-1" });
    assert.equal(result.count, null);
    assert.match(result.reason, /no provider-call start/);
  });

  it("fails closed on duplicates, missing terminals, nothing answered, and mixed sessions", () => {
    for (const corrupt of [
      (counter) => {
        counter.observeStarted({ runId: "r", callId: "c", sessionKey: "s" });
        counter.observeStarted({ runId: "r", callId: "c", sessionKey: "s" });
        counter.observeEnded(completed("r", "c", "s"));
      },
      (counter) => {
        counter.observeStarted({ runId: "r", callId: "c", sessionKey: "s" });
      },
      (counter) => {
        counter.observeStarted({ runId: "r", callId: "c", sessionKey: "s" });
        counter.observeEnded({
          runId: "r", callId: "c", sessionKey: "s", outcome: "error",
        });
      },
      (counter) => {
        counter.observeStarted({ runId: "r", callId: "c", sessionKey: "other" });
        counter.observeEnded(completed("r", "c", "other"));
      },
    ]) {
      const counter = createModelCallCounter();
      counter.begin("s");
      corrupt(counter);
      assert.equal(counter.finish("s", { runId: "r" }).count, null);
    }
  });

  it("counts the calls answered and not one that ended in error, which voids nothing", () => {
    // THE rule (`answered`): the gateway records a completion only for a
    // call it answered, so an errored call is in neither count. Mutation:
    // withhold the count when any call errored -> null, red.
    const counter = createModelCallCounter();
    counter.begin("s");
    for (const [callId, outcome] of [["a", "completed"], ["b", "error"], ["c", "completed"]]) {
      counter.observeStarted({ runId: "r", callId, sessionKey: "s" });
      counter.observeEnded({ runId: "r", callId, sessionKey: "s", outcome });
    }
    assert.deepEqual(counter.finish("s", { runId: "r" }), { count: 2, reason: null });
  });

  it("at the agent's end, counts the calls answered and names one still in flight", () => {
    // The same rule as at the cut and in the Python SDK: a call started and
    // not ended when the agent ended was not answered, so it is not counted
    // and voids nothing; it is NAMED (`inFlight`), never silently dropped.
    // Mutations: void the count for an unended call -> null, red; drop
    // `inFlight` -> undefined, red.
    const counter = createModelCallCounter();
    counter.begin("s");
    for (const [callId, outcome] of [["a", "completed"], ["b", "error"], ["c", "completed"]]) {
      counter.observeStarted({ runId: "r", callId, sessionKey: "s" });
      counter.observeEnded({ runId: "r", callId, sessionKey: "s", outcome });
    }
    counter.observeStarted({ runId: "r", callId: "d", sessionKey: "s" });
    counter.observeStarted({ runId: "r", callId: "e", sessionKey: "s" });
    assert.deepEqual(counter.finish("s", { runId: "r" }), {
      count: 2, reason: null, inFlight: 2 });
    // Nothing answered is still no count, and the unended call still named.
    counter.begin("s");
    counter.observeStarted({ runId: "r", callId: "a", sessionKey: "s" });
    const none = counter.finish("s", { runId: "r" });
    assert.equal(none.count, null);
    assert.equal(none.inFlight, 1);
    // Corrupt evidence beside an unended call is still refused whole.
    counter.begin("s");
    counter.observeStarted({ runId: "r", callId: "a", sessionKey: "s" });
    counter.observeEnded(completed("r", "a", "s"));
    counter.observeEnded(completed("r", "a", "s"));
    counter.observeStarted({ runId: "r", callId: "b", sessionKey: "s" });
    assert.match(counter.finish("s", { runId: "r" }).reason, /duplicated/);
  });

  it("answers below 400 only", () => {
    // The cross-SDK table is `tests/test_policy_call_count_parity.py`.
    assert.deepEqual(
      [200, 304, 399, 400, 429, 500, undefined, null, "x", true].map(answered),
      [true, true, true, false, false, false, false, false, false, false],
    );
  });

  it("at the cut, counts the calls answered so far, never one still in flight", () => {
    // Mutation: void the count for an unterminated call at the cut -> null, red.
    const counter = createModelCallCounter();
    counter.begin("s");
    counter.observeStarted({ runId: "r", callId: "a", sessionKey: "s" });
    counter.observeEnded(completed("r", "a", "s"));
    counter.observeStarted({ runId: "r", callId: "b", sessionKey: "s" });
    counter.observeEnded({ runId: "r", callId: "b", sessionKey: "s", outcome: "error" });
    counter.observeStarted({ runId: "r", callId: "c", sessionKey: "s" });
    assert.deepEqual(counter.cut("s", "r"), { count: 1, reason: null });
    // Consumed exactly once.
    assert.equal(counter.cut("s", "r").count, null);
    assert.equal(counter.activeCount, 0);
  });

  it("at the cut, says why there is no count when nothing was answered", () => {
    const counter = createModelCallCounter();
    counter.begin("s");
    const none = counter.cut("s", "r");
    assert.equal(none.count, null);
    assert.match(none.reason, /before the cut/);
    counter.begin("s");
    counter.observeStarted({ runId: "r", callId: "a", sessionKey: "s" });
    const inFlight = counter.cut("s", "r");
    assert.equal(inFlight.count, null);
    assert.match(inFlight.reason, /no model call was answered/);
    counter.begin("s");
    counter.markUncertain("s", "a subagent sampled elsewhere");
    assert.deepEqual(counter.cut("s", "r"), {
      count: null, reason: "a subagent sampled elsewhere" });
    // Corrupt evidence is refused at the cut as at the end: an answered call
    // beside it does not make it a count. Mutation: skip the `invalid`
    // check at the cut -> 1, red.
    counter.begin("s");
    counter.observeStarted({ runId: "r", callId: "a", sessionKey: "s" });
    counter.observeEnded(completed("r", "a", "s"));
    counter.observeStarted({ runId: "r", callId: "a", sessionKey: "s" });
    const corrupt = counter.cut("s", "r");
    assert.equal(corrupt.count, null);
    assert.match(corrupt.reason, /duplicated/);
  });

  it("keeps concurrent host runs separate by run and session identity", () => {
    const counter = createModelCallCounter();
    counter.begin("s1");
    counter.begin("s2");
    counter.observeStarted({ runId: "r2", callId: "c2", sessionKey: "s2" });
    counter.observeEnded(completed("r2", "c2", "s2"));
    counter.observeStarted({ runId: "r1", callId: "c1", sessionKey: "s1" });
    counter.observeEnded(completed("r1", "c1", "s1"));
    assert.equal(counter.finish("s1", { runId: "r1" }).count, 1);
    assert.equal(counter.finish("s2", { runId: "r2" }).count, 1);
  });

  it("accepts the host sessionId alias without weakening run binding", () => {
    const counter = createModelCallCounter();
    counter.begin("s1");
    assert.equal(counter.observeStarted({
      runId: "r1", callId: "c1", sessionId: "s1",
    }), true);
    assert.equal(counter.observeEnded({
      runId: "r1", callId: "c1", outcome: "completed",
    }, { sessionId: "s1" }), true);
    assert.deepEqual(counter.finish("s1", { runId: "r1" }), {
      count: 1, reason: null,
    });
  });

  it("does not attribute sessionless or conflicting evidence across rollouts", () => {
    const counter = createModelCallCounter();
    counter.begin("s1");
    counter.begin("s2");
    assert.equal(counter.observeStarted({ runId: "r0", callId: "c0" }), false);
    assert.equal(counter.finish("s1", { runId: "r0" }).count, null);
    assert.equal(counter.finish("s2", { runId: "r0" }).count, null);

    counter.begin("s1");
    counter.begin("s2");
    counter.observeStarted({ runId: "shared", callId: "a", sessionKey: "s1" });
    counter.observeStarted({ runId: "shared", callId: "b", sessionKey: "s2" });
    assert.equal(counter.finish("s1", { runId: "shared" }).count, null);
    assert.equal(counter.finish("s2", { runId: "shared" }).count, null);
  });

  it("ignores ordinary sessions and consumes stale run records on finish", () => {
    const counter = createModelCallCounter();
    counter.begin("rollout");
    assert.equal(counter.observeStarted({
      runId: "ordinary", callId: "outside", sessionKey: "human-chat",
    }), false);
    counter.observeStarted({ runId: "old", callId: "c", sessionKey: "rollout" });
    counter.observeEnded(completed("old", "c", "rollout"));
    assert.equal(counter.finish("rollout", { runId: "different" }).count, null);

    counter.begin("rollout");
    assert.equal(counter.finish("rollout", { runId: "old" }).count, null);
  });
});

describe("rollout reporting", () => {
  function harness() {
    const reports = [];
    const warnings = [];
    const driver = createRolloutDriver({
      env: testEnv(),
      transport: {
        claim: async () => ({ rollouts: [{ rolloutId: "r1", turnInput: "go" }] }),
        report: async (_rollout, output) => reports.push(output),
        abandon: async () => {},
      },
      enqueue: async () => ({ enqueued: true }),
      logger: { info() {}, warn: (message) => warnings.push(String(message)) },
    });
    return { driver, reports, warnings };
  }

  it("reports the host count without consulting the gateway", async () => {
    const h = harness();
    await h.driver.onSessionStart({ sessionKey: "s1" });
    h.driver.onModelCallStarted({ runId: "run-1", callId: "call-1", sessionKey: "s1" });
    h.driver.onModelCallEnded(completed("run-1", "call-1", "s1"));
    h.driver.onModelCallStarted({ runId: "run-1", callId: "call-2", sessionKey: "s1" });
    h.driver.onModelCallEnded(completed("run-1", "call-2", "s1"));
    await h.driver.onAgentEnd(
      { runId: "run-1", success: true, messages: [{ role: "assistant", content: "done" }] },
      { sessionKey: "s1" },
    );
    assert.equal(h.reports[0].llmCallCount, 2);
    assert.deepEqual(h.warnings, []);
  });

  it("reports the answered count of an agent that ended with a call in flight, and names it", async () => {
    // Mutation: report no events for `inFlight` -> no llm_calls_in_flight, red.
    const h = harness();
    await h.driver.onSessionStart({ sessionKey: "s1" });
    h.driver.onModelCallStarted({ runId: "run-1", callId: "call-1", sessionKey: "s1" });
    h.driver.onModelCallEnded(completed("run-1", "call-1", "s1"));
    h.driver.onModelCallStarted({ runId: "run-1", callId: "call-2", sessionKey: "s1" });
    await h.driver.onAgentEnd(
      { runId: "run-1", success: true, messages: [{ role: "assistant", content: "done" }] },
      { sessionKey: "s1" },
    );
    assert.equal(h.reports[0].llmCallCount, 1);
    assert.deepEqual(h.reports[0].events, [{
      kind: "llm_calls_in_flight",
      detail: "1 policy call(s) were still in flight when the agent ended; " +
        "they are not in llm_call_count",
      in_flight: 1,
    }]);
    assert.deepEqual(rolloutOutputToWire(h.reports[0]).events, h.reports[0].events);
    assert.deepEqual(h.warnings, []);
  });

  it("says why there is no count, then names the call in flight, when nothing was answered", async () => {
    // The same two events, in the same order, as the Python runner's.
    // Mutation: push the in-flight event first -> order, red.
    const h = harness();
    await h.driver.onSessionStart({ sessionKey: "s1" });
    h.driver.onModelCallStarted({ runId: "run-1", callId: "call-1", sessionKey: "s1" });
    await h.driver.onAgentEnd(
      { runId: "run-1", success: false, messages: [{ role: "assistant", content: "done" }] },
      { sessionKey: "s1" },
    );
    assert.equal(h.reports[0].llmCallCount, undefined);
    assert.deepEqual(h.reports[0].events.map((e) => e.kind),
      ["llm_calls_uncounted", "llm_calls_in_flight"]);
    assert.equal(h.reports[0].events[1].in_flight, 1);
  });

  it("names a custom counter's in-flight calls only when it states a positive integer", async () => {
    for (const [inFlight, kinds] of [
      [2, ["llm_calls_in_flight"]], [0, undefined], [-1, undefined], [1.5, undefined],
      ["1", undefined], [undefined, undefined],
    ]) {
      const reports = [];
      const driver = createRolloutDriver({
        env: testEnv(),
        transport: {
          claim: async () => ({ rollouts: [{ rolloutId: "r1", turnInput: "go" }] }),
          report: async (_rollout, output) => reports.push(output),
          abandon: async () => {},
        },
        enqueue: async () => ({ enqueued: true }),
        logger: { info() {}, warn() {} },
        modelCalls: {
          begin() { return true; },
          finish() { return { count: 3, reason: null, inFlight }; },
        },
      });
      await driver.onSessionStart({ sessionKey: "s1" });
      await driver.onAgentEnd(
        { runId: "run-1", messages: [{ role: "assistant", content: "done" }] },
        { sessionKey: "s1" },
      );
      assert.equal(reports[0].llmCallCount, 3, String(inFlight));
      assert.deepEqual(reports[0].events?.map((e) => e.kind), kinds, String(inFlight));
    }
  });

  it("omits missing evidence and tells the operator it is ineligible", async () => {
    const h = harness();
    await h.driver.onSessionStart({ sessionKey: "s1" });
    await h.driver.onAgentEnd(
      { runId: "run-1", success: true, messages: [{ role: "assistant", content: "done" }] },
      { sessionKey: "s1" },
    );
    assert.equal(h.reports[0].llmCallCount, undefined);
    assert.equal("llm_call_count" in rolloutOutputToWire(h.reports[0]), false);
    assert.equal(h.warnings.length, 1);
    assert.match(h.warnings[0], /ineligible for verified on-policy training/);
  });

  it("lets a broken custom observer cost eligibility, never the report", async () => {
    const reports = [];
    const driver = createRolloutDriver({
      env: testEnv(),
      transport: {
        claim: async () => ({ rollouts: [{ rolloutId: "r1", turnInput: "go" }] }),
        report: async (_rollout, output) => reports.push(output),
        abandon: async () => {},
      },
      enqueue: async () => ({ enqueued: true }),
      modelCalls: {
        begin() { throw new Error("broken begin"); },
        finish() { throw new Error("broken finish"); },
      },
    });
    await driver.onSessionStart({ sessionKey: "s1" });
    await assert.doesNotReject(() => driver.onAgentEnd(
      { runId: "run-1", messages: [{ role: "assistant", content: "done" }] },
      { sessionKey: "s1" },
    ));
    assert.equal(reports.length, 1);
    assert.equal(reports[0].llmCallCount, undefined);
  });

  it("holds out a rollout whose session spawned a subagent, naming the cause", async () => {
    // A subagent the rollout spawns runs in a session of its own, which is
    // not routed to the rollout's gateway (its parent is named only by
    // `subagent_spawned`, after its run started), so it samples the host's
    // model while its result feeds the rollout's answer. Counted calls of
    // the rollout's own session alone then reported a count the gateway
    // agreed with, and mixed-policy output passed as on-policy. Mutation:
    // `onSubagentSpawned` marks nothing -> the count of 1 is reported, red.
    const h = harness();
    await h.driver.onSessionStart({ sessionKey: "s1" });
    h.driver.onModelCallStarted({ runId: "run-1", callId: "call-1", sessionKey: "s1" });
    h.driver.onModelCallEnded(completed("run-1", "call-1", "s1"));
    const child = "agent:main:subagent:1b2c";
    assert.equal(h.driver.onSubagentSpawned(
      { childSessionKey: child },
      { childSessionKey: child, requesterSessionKey: "s1" }), true);
    // A subagent of that subagent descends from the same rollout.
    assert.equal(h.driver.onSubagentSpawned(
      {}, { childSessionKey: `${child}:subagent:9`, requesterSessionKey: child }), true);
    // One spawned from an ordinary session is not the rollout's.
    assert.equal(h.driver.onSubagentSpawned(
      {}, { childSessionKey: "agent:main:subagent:x", requesterSessionKey: "human" }), false);
    await h.driver.onAgentEnd(
      { runId: "run-1", success: true, messages: [{ role: "assistant", content: "done" }] },
      { sessionKey: "s1" },
    );
    assert.equal(h.reports[0].llmCallCount, undefined);
    assert.equal(h.warnings.filter((w) => w.includes("subagent")).length >= 1, true);
    assert.ok(h.warnings.some((w) => w.includes("r1") && w.includes(child)
      && w.includes("llm_calls_unobserved")), h.warnings.join("\n"));
    assert.ok(h.warnings.some((w) => w.includes("ineligible")
      && w.includes(child)), "the missing count names the subagent as its cause");
  });

  it("subscribes the host's subagent_spawned hook", () => {
    const handlers = new Map();
    const api = {
      on: (name, handler) => handlers.set(name, handler),
      config: { plugins: { entries: { flywheel: {
        hooks: { allowConversationAccess: true } } } } },
      session: { workflow: { enqueueNextTurnInjection: async () => ({ enqueued: true }) } },
      registerProvider: () => {},
    };
    registerRolloutDriver(api, {
      env: testEnv(), config: { mode: "training", apiKey: "key" }, pluginId: "flywheel",
      transport: { report: async () => {}, abandon: async () => {} },
    });
    assert.equal(typeof handlers.get("subagent_spawned"), "function");
  });

  it("registers no invented OpenClaw provider-call hooks or count claim", async () => {
    const handlers = new Map();
    const reports = [];
    const api = {
      on: (name, handler) => handlers.set(name, handler),
      config: {
        plugins: { entries: { flywheel: {
          hooks: { allowConversationAccess: true },
        } } },
      },
      session: { workflow: {
        enqueueNextTurnInjection: async () => ({ enqueued: true }),
      } },
      registerProvider: () => {},
    };
    const driver = registerRolloutDriver(api, {
      env: testEnv(),
      config: { mode: "training", apiKey: "key" },
      pluginId: "flywheel",
      transport: {
        report: async (_rollout, output) => reports.push(output),
        abandon: async () => {},
      },
    });
    assert.equal(handlers.has("model_call_started"), false);
    assert.equal(handlers.has("model_call_ended"), false);
    driver.track("s1", { rolloutId: "r1" });
    await driver.onAgentEnd(
      { runId: "run-1", messages: [{ role: "assistant", content: "done" }] },
      { sessionKey: "s1" },
    );
    assert.equal(reports[0].llmCallCount, undefined);
  });
});
