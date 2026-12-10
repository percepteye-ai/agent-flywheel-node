/**
 * Independent model-call accounting for one bounded rollout lifecycle.
 *
 * The control plane observes requests that reach its gateway. This counter is
 * deliberately the other witness: a host adapter feeds provider-call start
 * and terminal events, identified by the host's own run and call ids. It
 * never reads a gateway count and never derives a count from transcript
 * messages. Missing, duplicate, or cross-session evidence yields no count
 * rather than a guess. A call started and not yet ended when the agent ends
 * is not answered: it is not counted, voids nothing, and is named on the
 * rollout (`inFlight`, the `llm_calls_in_flight` event).
 *
 * THE RULE, one in both SDKs (`answered` here, `policy_calls.answered` in
 * Python): a call is counted when it was ANSWERED below 400. A call answered
 * 400 or above, or never answered (the connection failed), ends `error`: it
 * is not counted, and it does not void the calls that were answered. That is
 * what the count is compared with -- the control plane reconciles it against
 * the completions its gateway RECORDED for the rollout, and the gateway
 * records one only for a call it answered; a refusal is passed back as an
 * error and stored nowhere. Withholding the whole count for one refused call
 * held a rollout out of training as `llm_calls_unobserved` when both counts
 * would have agreed.
 */

const MAX_PENDING_RUNS = 1024;

/**
 * THE predicate a model call is counted by: it was answered, below 400.
 * `policy_calls.answered` in the Python SDK; the cross-SDK parity test
 * (`tests/test_policy_call_count_parity.py` there) drives both.
 */
export function answered(status) {
  let n = null;
  if (typeof status === "number") n = status;
  else if (typeof status === "string" && /^\s*[+-]?\d+\s*$/.test(status)) n = Number(status);
  return n !== null && Number.isFinite(n) && n < 400;
}

const nonempty = (value) => (
  typeof value === "string" && value.trim() ? value.trim() : null
);

const runIdOf = (event, ctx) => nonempty(event?.runId) ?? nonempty(ctx?.runId);
const callIdOf = (event) => nonempty(event?.callId);
const sessionKeyOf = (event, ctx) => (
  nonempty(event?.sessionKey) ?? nonempty(event?.sessionId)
  ?? nonempty(ctx?.sessionKey) ?? nonempty(ctx?.sessionId)
);

function newRun(sessionKey) {
  return {
    sessionKey,
    started: new Set(),
    ended: new Map(),
    invalid: null,
  };
}

/**
 * Create a framework-neutral counter. An adapter owns the event mapping; core
 * owns lifecycle binding and refuses evidence that cannot name one exact run.
 */
export function createModelCallCounter() {
  /** session key -> active rollout lifecycle */
  const active = new Map();
  /** host run id -> independently observed provider calls */
  const runs = new Map();

  function cleanupSession(sessionKey) {
    for (const [runId, record] of runs) {
      if (record.sessionKey === sessionKey) runs.delete(runId);
    }
  }

  function begin(sessionKey) {
    const key = nonempty(sessionKey);
    if (key === null || active.has(key)) return false;
    active.set(key, { uncertain: null });
    return true;
  }

  function abandon(sessionKey) {
    const key = nonempty(sessionKey);
    if (key === null) return false;
    const removed = active.delete(key);
    cleanupSession(key);
    return removed;
  }

  /**
   * This lifecycle's count cannot be attested, for `reason`: a model call
   * served for it that no adapter can see (a subagent the rollout spawned,
   * sampling on the host's own model). `finish` then yields no count and
   * names this reason. False when the session has no active lifecycle.
   */
  function markUncertain(sessionKey, reason) {
    const state = active.get(nonempty(sessionKey));
    if (state === undefined) return false;
    state.uncertain ??= reason;
    return true;
  }

  function markEveryActive(reason) {
    for (const state of active.values()) state.uncertain ??= reason;
  }

  function recordFor(event, ctx, phase) {
    if (active.size === 0) return null;
    const sessionKey = sessionKeyOf(event, ctx);
    if (sessionKey === null) {
      // With concurrent rollouts there is no principled target. Poison every
      // candidate rather than attaching an out-of-band call to whichever run
      // happens to finish next.
      markEveryActive(`${phase} carried no session identity`);
      return null;
    }
    const lifecycle = active.get(sessionKey);
    // Provider events for ordinary, non-rollout sessions are out of scope and
    // must not contaminate a concurrently claimed rollout.
    if (lifecycle === undefined) return null;
    const runId = runIdOf(event, ctx);
    if (runId === null) {
      lifecycle.uncertain ??= `${phase} carried no run id`;
      return null;
    }
    let record = runs.get(runId);
    if (record === undefined) {
      record = newRun(sessionKey);
      runs.set(runId, record);
      while (runs.size > MAX_PENDING_RUNS) {
        const evictedRunId = runs.keys().next().value;
        const evicted = runs.get(evictedRunId);
        runs.delete(evictedRunId);
        const owner = active.get(evicted?.sessionKey);
        if (owner !== undefined) {
          owner.uncertain ??= "model-call evidence exceeded the pending-run limit";
        }
      }
    } else if (record.sessionKey !== sessionKey) {
      record.invalid ??= "one run carried conflicting session identities";
      lifecycle.uncertain ??= record.invalid;
      const owner = active.get(record.sessionKey);
      if (owner !== undefined) {
        owner.uncertain ??= record.invalid;
      }
      return null;
    }
    return record;
  }

  function observeStarted(event, ctx = {}) {
    const record = recordFor(event, ctx, "model-call start");
    if (record === null) return false;
    const callId = callIdOf(event);
    if (callId === null) {
      record.invalid ??= "a model-call start carried no call id";
      return false;
    }
    if (record.started.has(callId)) {
      record.invalid ??= `model-call start ${JSON.stringify(callId)} was duplicated`;
      return false;
    }
    record.started.add(callId);
    return true;
  }

  function observeEnded(event, ctx = {}) {
    const record = recordFor(event, ctx, "model-call end");
    if (record === null) return false;
    const callId = callIdOf(event);
    if (callId === null) {
      record.invalid ??= "a model-call end carried no call id";
      return false;
    }
    if (!record.started.has(callId)) {
      record.invalid ??= `model-call end ${JSON.stringify(callId)} had no observed start`;
      return false;
    }
    if (record.ended.has(callId)) {
      record.invalid ??= `model-call end ${JSON.stringify(callId)} was duplicated`;
      return false;
    }
    if (event?.outcome !== "completed" && event?.outcome !== "error") {
      record.invalid ??= `model-call end ${JSON.stringify(callId)} had no terminal outcome`;
      return false;
    }
    record.ended.set(callId, event.outcome);
    return true;
  }

  /**
   * Consume the measurement exactly once when the matching agent run ends:
   * `{count, reason}`, plus `inFlight` (the calls started and not ended)
   * when there were any.
   */
  function finish(sessionKey, event, ctx = {}) {
    const key = nonempty(sessionKey);
    if (key === null) {
      return { count: null, reason: "the rollout had no session identity" };
    }
    const lifecycle = active.get(key);
    active.delete(key);
    const runId = runIdOf(event, ctx);
    const record = runId === null ? undefined : runs.get(runId);
    // Consume every observation owned by this lifecycle. A host may emit
    // retries under several run ids; retaining the non-terminal records would
    // let a later lifecycle inherit stale evidence if an id is reused.
    cleanupSession(key);
    if (lifecycle === undefined) {
      return { count: null, reason: "no model-call observation lifecycle was active" };
    }
    if (lifecycle.uncertain !== null) {
      return { count: null, reason: lifecycle.uncertain };
    }
    if (runId === null) {
      return { count: null, reason: "agent_end carried no run id" };
    }
    if (record === undefined || record.started.size === 0) {
      return {
        count: null,
        reason: "no provider-call start was observed for this run",
      };
    }
    if (record.invalid !== null) return { count: null, reason: record.invalid };
    if (record.sessionKey !== key) {
      return {
        count: null,
        reason: "model-call evidence belonged to a different session",
      };
    }
    // A call started and not ended when the agent ended was not answered
    // by then: it is not counted and does not void the calls that were
    // (THE RULE above, as at the cut). It is NAMED, never dropped silently:
    // `inFlight` rides the measurement and the rollout carries it as an
    // `llm_calls_in_flight` event. Whatever an unended start means -- an
    // agent that returned without awaiting a call, or an adapter that lost
    // an end -- the control plane's reconciliation is what settles it: a
    // call its gateway went on to record makes the counts disagree, and
    // the rollout is held out on that, with this event saying why.
    const inFlight = record.started.size - record.ended.size;
    const measured = answeredCount(record);
    return inFlight > 0 ? { ...measured, inFlight } : measured;
  }

  /**
   * The SDK cut the rollout off at its deadline: the calls answered UP TO
   * THE CUT, consumed exactly once. A call still in flight was not answered
   * and is not counted -- the Python runner's cut reads its count the same
   * way -- and, as at `finish`, an unterminated call does not void the rest.
   * Not named here: a call in flight is what a cut leaves, and the cut is
   * the rollout's stated termination.
   */
  function cut(sessionKey, runId) {
    const key = nonempty(sessionKey);
    if (key === null) {
      return { count: null, reason: "the rollout had no session identity" };
    }
    const lifecycle = active.get(key);
    active.delete(key);
    const id = nonempty(runId);
    const record = id === null ? undefined : runs.get(id);
    cleanupSession(key);
    if (lifecycle === undefined) {
      return { count: null, reason: "no model-call observation lifecycle was active" };
    }
    if (lifecycle.uncertain !== null) {
      return { count: null, reason: lifecycle.uncertain };
    }
    if (record === undefined || record.started.size === 0) {
      return {
        count: null,
        reason: "no provider-call start was observed before the cut",
      };
    }
    if (record.invalid !== null) return { count: null, reason: record.invalid };
    if (record.sessionKey !== key) {
      return {
        count: null,
        reason: "model-call evidence belonged to a different session",
      };
    }
    return answeredCount(record);
  }

  /** `record`'s answered calls (THE RULE above); never an asserted zero. */
  function answeredCount(record) {
    let count = 0;
    for (const outcome of record.ended.values()) {
      if (outcome === "completed") count += 1;
    }
    if (count === 0) {
      return {
        count: null,
        reason: "no model call was answered: every one observed ended in error " +
          "or was still in flight",
      };
    }
    return { count, reason: null };
  }

  return {
    begin,
    abandon,
    markUncertain,
    observeStarted,
    observeEnded,
    finish,
    cut,
    get activeCount() { return active.size; },
  };
}
