/**
 * TRAINING MODE: claim a rollout, hand it to the agent, report what happened.
 *
 * This is the half of the package that only exists in `training` mode. In
 * `production` mode `registerRolloutDriver` is NEVER CALLED, so none of these
 * hooks are subscribed and none of these calls can happen -- see `mode.js` for
 * why the split is the absence of a subscription rather than a branch inside a
 * handler.
 *
 * ── WHAT THE HOST ACTUALLY ALLOWS A THIRD-PARTY PLUGIN ────────────────────
 *
 * Every claim below was read out of the installed host (OpenClaw 2026.7.1-2),
 * not inferred from its documentation, because three of them are the opposite
 * of what the API surface suggests.
 *
 * `enqueueNextTurnInjection`  AVAILABLE. `enqueuePluginNextTurnInjection`
 *   (registry-B8eQDFB4.js:1405) has NO origin check, and
 *   `isPluginPromptInjectionEnabled` (:1389) is `!== false` -- DEFAULT-ALLOW.
 *   So delivering a task works on a default install, and it returns
 *   `{enqueued, id, sessionKey}`, which is a real verdict we can act on rather
 *   than a fire-and-forget. Limits are 32 KiB of text and 32 queued
 *   injections per session (:1368, :1370); over either, the host returns
 *   `enqueued:false` SILENTLY, which is why the size is checked here.
 *
 * `scheduleSessionTurn`       NOT AVAILABLE. `schedulePluginSessionTurn`
 *   (:1186) opens with `if (params.origin !== "bundled") return;` -- a silent
 *   no-op for any npm-installed plugin, returning `undefined`, which is
 *   indistinguishable from "cron service unavailable".
 *
 *   BUT THAT GATE IS ON THE WRAPPER, NOT ON THE CAPABILITY, and an earlier
 *   version of this comment drew the wrong conclusion from it -- that this
 *   plugin cannot start a turn at all. It can. `gateway_start` and
 *   `cron_changed` hand every plugin, whatever its origin, the RAW host cron
 *   service as `ctx.getCron()` (server-startup-post-attach-B3O9knW5.js:765,
 *   server-cron-Cwg2hJro.js:4384), `registerTypedHook` gates only conversation
 *   hooks by origin and prompt-injection hooks by policy -- neither covers
 *   `gateway_start` -- and `server-cron` contains no origin check anywhere. A
 *   job with `payload.kind: "agentTurn"` and `sessionTarget: "session:<key>"`
 *   reaches `runIsolatedAgentJob` (:2433) and then `runCronIsolatedAgentTurn`
 *   (:4484), which runs the agent.
 *
 *   THIS LANE USES THAT PATH, IN TRAINING MODE, AND SAYS SO. An earlier
 *   version of this header said the opposite -- "deliberately does not use
 *   that path" -- and it stayed there after `registerRolloutDriver` below
 *   started wiring it, which made the most sensitive claim in the package a
 *   false one. Reaching past a restriction the host states explicitly
 *   ("Bundled-only") by way of a service it hands out elsewhere is depending
 *   on what looks like an inconsistency in someone else's permission model,
 *   so it is done as a decision with three things designed in:
 *
 *     - TRAINING MODE ONLY, structurally: this function is not called at all
 *       in production, so a process serving real users can never start a turn
 *       on its own, whatever any setting says.
 *     - IN A DEDICATED SESSION, `percepteye-rollout-<id>`, never one a person
 *       is using, and with `delivery.mode: "none"` so training output cannot
 *       surface in a human's chat.
 *     - DEGRADING WHEN THE SEAM CLOSES, which a patch release may do at any
 *       time: the runner stops polling and this file's injection lane carries
 *       on alone. See `unattended.js` for the mechanism and why stopping (not
 *       just announcing) is the whole of it.
 *
 *   The injection lane below is NOT replaced by any of that. It stays
 *   subscribed and it is what runs when there is no cron: the task is placed
 *   in the NEXT turn the operator or harness starts. The Python SDK's CLI-hook
 *   lane has the same shape -- there a SessionStart hook writes the task into
 *   the working directory -- so the parity statement holds; this lane simply
 *   delivers into the agent's real context, exactly once, with a delivery
 *   verdict.
 *
 * `agent_end`                 CONVERSATION-GATED. It is in
 *   `CONVERSATION_HOOK_NAMES`, and a non-bundled plugin's registration is
 *   dropped with a host-side warning unless
 *   `plugins.entries.<id>.hooks.allowConversationAccess=true` (:4225-4235).
 *   The refusal is a bare `return` -- `api.on()` reports nothing either way --
 *   so it cannot be detected after the fact and is read from `api.config`
 *   instead, using the host's own predicate.
 *
 * `subagent_spawned`           AVAILABLE, not conversation-gated. Its context
 *   names `requesterSessionKey` and `childSessionKey` -- the only place a
 *   subagent's parent is named at all (its session key is
 *   `agent:<id>:subagent:<uuid>`, openclaw-tools-KulZ1cdH.js:11227) -- and it
 *   fires after the subagent's run was started (:11619). Used to hold a
 *   rollout that spawned one out of training (`onSubagentSpawned`).
 *
 * llm_input / llm_output are available, but they bracket a host attempt
 * rather than each provider invocation and carry no call id. Tool loops,
 * retries, and compaction can issue several provider calls inside one
 * attempt. This adapter therefore makes no llm_call_count claim. A custom
 * host adapter may inject the generic counter only with true per-call evidence.
 *
 * A claimed rollout is a LEASE on work nobody else can take. Claiming one we
 * cannot report is worse than not claiming it: the task sits unrunnable until
 * the lease lapses, and the queue looks busy while nothing progresses. So
 * conversation access is part of `canDrive` rather than something discovered
 * at report time -- and when it is missing the operator gets one line naming
 * the exact setting, instead of a queue that quietly stops moving.
 *
 * ── AND REPORTING IT IS NOT ALLOWED TO BE SILENT ──────────────────────────
 *
 * The other half of that sentence was missing for as long as this file has
 * existed. `onAgentEnd` awaited `transport.report` and its `catch` logged one
 * warning, so an outcome the control plane did not accept was gone: held in a
 * local variable that went out of scope, with the row then swept to
 * `abandoned` / `deadline_exceeded` by a reaper whose detail says no agent
 * ever claimed it. Every rollout on one OPSD queue came back that way.
 *
 * `outbox.js` is the fix and its header is the long version. What this file
 * owes it is two seams, both named here so a third lane cannot be written
 * without them:
 *
 *   PRODUCER  `onAgentEnd` delivers through `spool.deliver`, which writes the
 *             outcome to disk BEFORE the first network call.
 *   CONSUMER  `claim` drains the outbox before every claim, in BOTH lanes --
 *             which is why `unattended.js` has no transport of its own.
 */
import {
  agentCode, agentCodeLine, pinnedCodeRoot, ROOT_ENV, ROOT_SETTING,
} from "./agent-code.js";
import { createGatewayRelay } from "./gateway-relay.js";
import { GET_A_KEY } from "./config.js";
import {
  applyDeclaration,
  declarationRegistrationFields,
} from "./declaration.js";
import { OPENCLAW_HOST } from "./describe.js";
import { ConfigurationError, LeaseLost } from "./errors.js";
import { isLowerSha256 } from "./execution-identity.js";
import { conversationAccessGranted, lastAssistantText } from "./host.js";
import { SDK_UA } from "./http.js";
import { createModelCallCounter } from "./model-calls.js";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { createLeaseJournal, leaseDir } from "./leases.js";
import { createOutbox, outboxDir, pathSegment } from "./outbox.js";
import { isSubagentSessionKey } from "./scope.js";
import { percepteyeHome } from "./session.js";
import { declareRulebook, rulesNeverSent } from "./transport.js";
import {
  appendRecordedCheck, readRecordedChecks, readTrajectory, takeReportedOutcome,
  TOOL_CALLS_FILENAME, TRAJECTORY_DIR_ENV,
} from "./trajectory.js";
import { createUnattendedRunner, cronTurnStarter } from "./unattended.js";
import { CONTRACT_VERSION, TERMINATION_CLASSES } from "./wire.js";
import {
  PROVIDER_ID, PROVIDER_TRANSPORT_API, registerFlywheelProvider,
  subscribeModelResolve,
} from "./policy.js";

export const SESSION_START = "session_start";
export const SESSION_END = "session_end";
export const AGENT_END = "agent_end";
export const BEFORE_AGENT_RUN = "before_agent_run";
export const BEFORE_TOOL_CALL = "before_tool_call";
export const GATEWAY_START = "gateway_start";
export const GATEWAY_STOP = "gateway_stop";
export const SUBAGENT_SPAWNED = "subagent_spawned";

/** The host's own ceilings, so an oversized task is refused, not dropped. */
export const MAX_INJECTION_BYTES = 32 * 1024;

/**
 * The model a rollout asks its gateway for. SYMBOLIC, as Mission Control's
 * per-rollout gateway documents it (`inference.py`): the agent must not know
 * or choose which model is under training, and the gateway replaces this
 * with the checkpoint the rollout was minted for.
 */
export const ROLLOUT_MODEL = "policy";

/**
 * A lease the control plane states within this many seconds of the rollout's
 * deadline is AT the deadline, which caps it: the two are serialized
 * separately, and a beat a second early buys nothing either way. The Python
 * runner's `_LEASE_AT_DEADLINE_SLACK_S`.
 */
const LEASE_AT_DEADLINE_SLACK_S = 1;

/**
 * How long before a rollout's deadline it is stopped and reported: the
 * Python runner's `REPORT_MARGIN_S` floor. A rollout run up to its deadline
 * exactly has no time left to report into a lease the server has not yet
 * swept.
 */
export const REPORT_MARGIN_MS = 10_000;

/** The first wait before a TRANSIENT registration failure is retried. */
export const REGISTRATION_RETRY_BASE_MS = 5_000;
/** The longest wait between registration retries. */
export const REGISTRATION_RETRY_MAX_MS = 300_000;

/**
 * Whether a registration failure is TRANSIENT -- worth asking again later:
 * no answer at all (`statusCode` null: a network error, a timeout), a 5xx,
 * or a 429. A 4xx is the control plane's refusal and a ConfigurationError is
 * this install's (no compatible contract, a transport without the method);
 * neither changes by asking again.
 */
export function registrationFailureIsTransient(err) {
  if (err instanceof ConfigurationError || err?.name === "ConfigurationError") {
    return false;
  }
  if (err?.name !== "TransportError" && err?.name !== "LeaseLost") return false;
  const status = err?.statusCode ?? null;
  return status === null || status >= 500 || status === 429;
}

/** Where a rollout's credential comes from, said one way. */
export const ROLLOUT_KEY_ORIGIN =
  "the rollout's own key for its per-rollout gateway (the claim's api_key)";

/**
 * Everything that must be true before this install claims work.
 *
 * Returns `{canDrive, reason}` -- and the reason names ONE cause, the first
 * unmet one, rather than listing every possible cause for all of them. An
 * operator reading "set allowConversationAccess" acts; an operator reading
 * "check your mode, key and hooks" opens three files.
 */
export function driveVerdict(config, api, pluginId) {
  if (config?.mode !== "training") {
    return {
      canDrive: false,
      reason:
        `mode is '${config?.mode}', so this install claims no rollouts. ` +
        `Set PERCEPTEYE_AGENT_MODE=training to contribute.`,
    };
  }
  if (!config?.apiKey) {
    return {
      canDrive: false,
      reason:
        "training mode is set but no API key resolved, so there is no control " +
        "plane to claim from. Set PERCEPTEYE_API_KEY, or " +
        `plugins.entries.${pluginId}.config.apiKey. No key yet? ` +
        `${GET_A_KEY[0].toUpperCase()}${GET_A_KEY.slice(1)}.`,
    };
  }
  if (!conversationAccessGranted(api, pluginId)) {
    return {
      canDrive: false,
      reason:
        `rollouts need the agent's ANSWER, which arrives on the '${AGENT_END}' ` +
        `hook, and this host drops that hook for non-bundled plugins unless ` +
        `plugins.entries.${pluginId}.hooks.allowConversationAccess=true. ` +
        `Claiming work we cannot report would hold a lease until it lapsed, ` +
        `so nothing is claimed until that is set.`,
    };
  }
  return { canDrive: true, reason: null };
}

/**
 * Where one claimed rollout's tool calls are recorded:
 * `$PERCEPTEYE_HOME/trajectories/<agentId>/<rolloutId>/`, beside the outbox
 * and keyed the same way. ONE DIRECTORY PER ROLLOUT, as the Python runner
 * gives each rollout its own (`_trajectory_dir`): a process-wide directory
 * would hand one rollout every call the process ever made.
 */
export function rolloutTrajectoryDir(agentId, rolloutId, env = process.env) {
  return join(
    percepteyeHome(env), "trajectories", pathSegment(agentId ?? "agent"),
    pathSegment(rolloutId),
  );
}

/** The task, as the agent will read it. */
export function taskText(rollout) {
  return (
    `A PerceptEye rollout has been assigned to this session.\n\n` +
    `Rollout id: ${rollout.rolloutId}\n\n` +
    `Task:\n${rollout.turnInput}\n`
  );
}

/**
 * The claim-deliver-report loop, with no host bound to it.
 *
 * `deps` is every host call this needs, so the loop is testable without
 * constructing an OpenClaw api: `enqueue` is
 * `api.session.workflow.enqueueNextTurnInjection`.
 */
export function createRolloutDriver({
  transport, enqueue, cancel = null, logger = null, executionIdentity = null,
  modelCalls = createModelCallCounter(),
  heartbeatScheduler = (callback, delayMs) => {
    const timer = setTimeout(callback, delayMs);
    timer.unref?.();
    return timer;
  },
  heartbeatCanceller = (timer) => clearTimeout(timer),
  now = () => Date.now(),
  env = process.env,
  outbox = null,
  // Whether this host's tool recorder writes a rollout's calls where
  // `trajectoryDirFor` says (index.js wires it). Only then are they read
  // back and reported: a driver with no recorder behind it cannot claim to
  // have observed zero calls.
  recordsToolCalls = false,
  // How many rollouts this worker runs at once, across BOTH lanes: what
  // registration declares (`concurrency`). See `reserve`.
  concurrency = 1,
  // How a rollout reaches its gateway: through this local relay, which rides
  // out a Mission Control restart (`gateway-relay.js`). Started here; until
  // it is listening, or switched off, a rollout uses its own address.
  gatewayRelay = createGatewayRelay({ env }),
  // The HTTP stacks this host's model-call witness watches, named on a
  // rollout reported with no count (`uncountedEvent`); null when the counter
  // is fed by the host's own hooks.
  countedThrough = null,
}) {
  if (!transport) throw new ConfigurationError("a transport is required");
  gatewayRelay?.start?.().catch?.((err) => {
    logger?.warn?.(`[agent-flywheel] the gateway relay did not start (${err?.message ?? err}); rollouts use their gateway directly.`);
  });
  if (typeof enqueue !== "function") {
    throw new ConfigurationError("an enqueue function is required");
  }
  if (cancel !== null && typeof cancel !== "function") {
    throw new ConfigurationError("cancel must be a function when supplied");
  }

  /**
   * Durable delivery, always on.
   *
   * NOT OPTIONAL and not behind a setting. A result held only in a local
   * variable is the whole incident this lane was rewritten for, and a
   * capability that ships dormant is a capability nobody gets. The directory
   * is resolved from `env` for the same reason `capture.js` resolves its root
   * that way: one answer to "where does this package write", honouring
   * PERCEPTEYE_HOME, with no second environment flag.
   */
  const spool = outbox ?? createOutbox({
    dir: outboxDir(transport?.agentId, env),
    // The ONE way a result leaves this SDK, on the first attempt and on every
    // redelivery alike.
    send: (rollout, output) => transport.report(rollout, output),
    logger,
    now,
  });

  /**
   * The leases this driver holds, written down so that a restart hands back
   * what a stopped process was running (`leases.js`). Always on, for the
   * outbox's reason above, and resolved from `env` the same way.
   */
  const leases = createLeaseJournal({
    dir: leaseDir(transport?.agentId, env),
    outboxDir: spool?.dir ?? null,
    logger,
    now,
  });
  /** Hand back a stopped process's rollouts before the first claim, and
   * again in front of later claims only while that could not be done. */
  let handBackDue = true;

  /** sessionKey -> the rollout this session is running. */
  const inFlight = new Map();
  /**
   * subagent sessionKey -> the rollout session it descends from, as the
   * host's `subagent_spawned` names it (`onSubagentSpawned`). Bounded.
   */
  const subagentOf = new Map();
  /** Rollouts already said to have spawned a subagent: said once each. */
  const subagentSaid = new WeakSet();
  /** sessionKey -> fixed-cadence lease renewal for its current rollout. */
  const heartbeats = new Map();
  /** sessionKey -> host run id (or null), once the injected turn starts. */
  const activeRuns = new Map();
  /**
   * sessionKey -> rollout whose terminal result request is in progress.
   *
   * A heartbeat is deliberately kept alive through that request. The result
   * may close the lease just before an overlapping heartbeat reaches the
   * server, in which case that heartbeat's 410 is completion, not revocation.
   * Keeping this state separate prevents the completed turn from fencing the
   * next unrelated run in the same session.
   */
  const reporting = new Map();
  /**
   * A lease lost before model submission. `agent_turn_prepare` drains the
   * exactly-once injection before `before_agent_run`, so blocking that one run
   * both prevents stale work and consumes the now-invalid injection.
   */
  const blockNextRun = new Set();
  /** sessionKey -> revoked host run id (or null when the host omitted it). */
  const revokedRuns = new Map();
  /**
   * Sessions with a claim in flight but not yet recorded.
   *
   * SEPARATE FROM `inFlight`, because `inFlight` cannot be populated until the
   * claim returns and the guard has to hold across that await. Checking
   * `inFlight` alone let two `session_start` events for one session both pass
   * the check before either finished claiming -- two leases for one session,
   * of which only the second could ever be delivered or reported, with the
   * first left to lapse.
   */
  const claiming = new Set();
  /**
   * Sessions that ENDED while a claim for them was in flight. The claim
   * checks after its await: a session that ended in between (the long poll
   * can take a while) gets no rollout -- the claimed one goes straight back.
   * Kept only while that claim is, so it is bounded by `claiming`.
   */
  const endedWhileClaiming = new Set();
  /** Claims in flight in either lane, counted against `concurrency`. */
  let reserved = 0;

  /**
   * THE ONE CONCURRENCY GATE. Both lanes take a slot before they claim and
   * give it back once the claim has settled -- by then a claimed rollout is
   * in `inFlight`, which holds its place. Each lane used to check only its
   * own work, so the attended lane and the unattended runner could hold two
   * rollouts at once on a worker registered with `concurrency: 1`.
   */
  function reserve() {
    if (inFlight.size + reserved >= concurrency) return false;
    reserved += 1;
    return true;
  }
  function release() {
    if (reserved > 0) reserved -= 1;
  }
  /** sessionKey -> the timer that stops its rollout at `deadlineTs`. */
  const deadlines = new Map();
  let warnedMissingModelCallCount = false;

  /** Whether the server's deadline for `rollout` has already passed. */
  const pastDeadline = (rollout) => Number.isFinite(rollout?.deadlineTs)
    && rollout.deadlineTs > 0 && rollout.deadlineTs * 1000 <= now();

  function clearDeadline(sessionKey) {
    const timer = deadlines.get(sessionKey);
    if (timer === undefined) return;
    deadlines.delete(sessionKey);
    try { heartbeatCanceller(timer); } catch { /* a timer that is gone */ }
  }

  // ── WHERE A ROLLOUT SAMPLES ────────────────────────────────────────────
  //
  // THROUGH ITS OWN GATEWAY, `rollout.llmUrl` with `rollout.apiKey`, and
  // nowhere else. Those calls are the policy being trained, and the gateway
  // is where Mission Control captures them; the Python SDK points a rollout
  // there with OPENAI_BASE_URL. This lane parsed both fields and read neither,
  // so every OpenClaw rollout ran on the host's configured model and was
  // scored as the checkpoint's.
  //
  // The mechanism is production's, not a second one: `before_model_resolve`
  // names the provider this plugin registers (`policy.js
  // registerFlywheelProvider`), and its transport and credential seams answer
  // with the routed rollout's address and key. The host's provider contexts
  // carry no session, so they answer for the rollout the model hook last
  // routed -- one at a time, which the shared claim gate guarantees -- and
  // only while it is still in flight: when it ends, a later call through the
  // provider finds no address, and the session's next turn is not routed.
  let routed = null;
  const live = (rollout) => {
    if (!rollout) return false;
    for (const held of inFlight.values()) if (held === rollout) return true;
    return false;
  };
  /** This rollout's own trajectory directory, or null without a recorder. */
  const trajectoryOf = (rollout) => (recordsToolCalls && rollout?.rolloutId
    ? rolloutTrajectoryDir(transport?.agentId, rollout.rolloutId, env)
    : null);
  /** Remove a rollout's trajectory once its calls are reported or moot. */
  const dropTrajectory = (rollout) => {
    const dir = trajectoryOf(rollout);
    if (!dir) return;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* disk */ }
  };

  const route = {
    /**
     * `before_model_resolve`: our provider for a session running a rollout --
     * that session only. A subagent the rollout spawns is not routed: its
     * parent cannot be known before its first model call, so the rollout is
     * held out of training instead (`onSubagentSpawned`).
     */
    handleModelResolve(_event, ctx) {
      const sessionKey = ctx?.sessionKey ?? ctx?.sessionId;
      const rollout = sessionKey ? inFlight.get(sessionKey) : null;
      if (!rollout?.llmUrl) return undefined;
      routed = rollout;
      return { providerOverride: PROVIDER_ID, modelOverride: ROLLOUT_MODEL };
    },
    /** The provider's address: the routed rollout's gateway, through the
     *  relay (`addressOf`). */
    normalizeTransport(ctx) {
      if (ctx?.provider !== PROVIDER_ID || !live(routed)) return undefined;
      return { api: PROVIDER_TRANSPORT_API, baseUrl: addressOf(routed) };
    },
    /** The provider's credential: the routed rollout's own key. */
    resolveSyntheticAuth(ctx) {
      if (ctx?.provider !== PROVIDER_ID || !live(routed) || !routed.apiKey) {
        return undefined;
      }
      return { apiKey: routed.apiKey, source: ROLLOUT_KEY_ORIGIN, mode: "api-key" };
    },
  };

  /** THE address a rollout's agent reaches its gateway by -- the relay's,
   *  answering only while the rollout is in flight -- so the provider's
   *  transport and the model-call witness name the same one. */
  function addressOf(rollout) {
    if (!rollout?.llmUrl) return rollout?.llmUrl;
    return gatewayRelay?.addressFor
      ? gatewayRelay.addressFor(rollout, () => live(rollout))
      : rollout.llmUrl;
  }

  function stopHeartbeat(sessionKey) {
    const state = heartbeats.get(sessionKey);
    if (!state) return;
    state.stopped = true;
    if (state.timer !== null) heartbeatCanceller(state.timer);
    heartbeats.delete(sessionKey);
  }

  function heartbeatIntervalFor(rollout) {
    // leaseExpiresTs is the absolute expiry the server actually granted.
    // Measure the duration ONCE: recomputing against a shrinking absolute
    // timestamp makes the interval collapse toward one second forever.
    const grantedMs = Number.isFinite(rollout?.leaseExpiresTs)
      ? rollout.leaseExpiresTs * 1000 - now()
      : null;
    const requestedMs = Number(transport?.leaseMs);
    const leaseMs = grantedMs !== null && grantedMs > 0
      ? grantedMs
      : (Number.isFinite(requestedMs) && requestedMs > 0
        ? requestedMs : 1_800_000);
    // The server accepts at most a ten-minute extension. A 30-minute initial
    // grant therefore cannot pace at 30m/3: that would schedule the next beat
    // exactly when the renewed 10-minute lease expires. Pace against the
    // smaller of the granted/requested duration and the renewal ceiling.
    return Math.max(1_000, Math.min(leaseMs, 600_000) / 3);
  }

  function startHeartbeat(sessionKey, rollout) {
    stopHeartbeat(sessionKey);
    if (!rollout?.leaseToken || typeof transport?.heartbeat !== "function") return;
    const state = {
      rollout,
      intervalMs: heartbeatIntervalFor(rollout),
      stopped: false,
      timer: null,
    };
    heartbeats.set(sessionKey, state);
    // A logger belongs to the host, and a host whose logger throws must not be
    // able to stop a lease being renewed. Every diagnostic below goes through
    // this rather than calling `logger` directly.
    const note = (message) => {
      try { logger?.warn?.(message); } catch { /* telemetry, not the lease */ }
    };
    const schedule = () => {
      if (state.stopped) return;
      try {
        state.timer = heartbeatScheduler(beat, state.intervalMs);
      } catch (err) {
        // The scheduler is injectable and on a real host it is the host's own
        // timer. If it refuses, this lease stops being renewed -- which is the
        // one outcome that has to be SAID rather than discovered from a
        // requeued rollout twenty minutes later.
        state.stopped = true;
        if (heartbeats.get(sessionKey) === state) heartbeats.delete(sessionKey);
        note(
          `[agent-flywheel] rollout ${rollout.rolloutId}'s lease can no longer ` +
          `be renewed because its heartbeat could not be scheduled ` +
          `(${err?.message ?? err}); the control plane will requeue it when ` +
          `the lease lapses.`,
        );
      }
    };
    /**
     * The lease is gone. Returns nothing; sets `state.stopped`.
     *
     * ONLY FOR THE STATE STILL IN FORCE. A heartbeat's answer can arrive
     * after its rollout was reported and the session moved on -- to an
     * ordinary turn, or to the NEXT rollout -- and a late 410 used to act on
     * whatever the session held by then: it added the session to
     * `blockNextRun` (the next ordinary turn was refused as
     * `percepteye_lease_lost`), deleted the successor's heartbeat without
     * clearing its timer, wiped its model-call count, fenced its tools and
     * cancelled its run. A state that is no longer the session's touches
     * nothing.
     */
    const onLeaseLost = async () => {
      const current = heartbeats.get(sessionKey) === state;
      state.stopped = true;
      if (!current) return;
      heartbeats.delete(sessionKey);
      if (state.timer !== null) heartbeatCanceller(state.timer);
      state.timer = null;
      if (reporting.get(sessionKey) === rollout) {
        // The terminal result request races this heartbeat. It owns the
        // authoritative outcome now; a 410 here can simply mean that the
        // result landed first and closed the lease. The agent run is
        // already over, so there is nothing to cancel or fence.
        return;
      }
      if (inFlight.get(sessionKey) === rollout) {
        inFlight.delete(sessionKey);
        clearDeadline(sessionKey);
      }
      dropTrajectory(rollout);
      // The control plane took it back; there is nothing left to hand back.
      leases.release(rollout);
      try { modelCalls?.abandon?.(sessionKey); } catch { /* evidence cleanup */ }
      const runStarted = activeRuns.has(sessionKey);
      const runId = activeRuns.get(sessionKey) ?? undefined;
      activeRuns.delete(sessionKey);
      if (!runStarted) blockNextRun.add(sessionKey);
      else revokedRuns.set(sessionKey, runId ?? null);
      let cancelled = false;
      if (cancel) {
        try {
          cancelled = await cancel({ sessionKey, runId, rollout }) === true;
          if (!cancelled && runStarted) {
            note(
              `[agent-flywheel] lease lost for rollout ${rollout.rolloutId}, ` +
              `but the host did not confirm that its active run stopped.`,
            );
          }
        } catch (cancelErr) {
          note(
            `[agent-flywheel] lease lost for rollout ${rollout.rolloutId}, and ` +
            `the host could not stop its run: ${cancelErr?.message ?? cancelErr}`,
          );
        }
      } else if (runStarted) {
        note(
          `[agent-flywheel] lease lost for rollout ${rollout.rolloutId}; this ` +
          `host exposes no active-run cancellation seam, so every later ` +
          `tool call from the revoked run will be blocked.`,
        );
      }
      note(
        `[agent-flywheel] lease lost for rollout ${rollout.rolloutId}; its ` +
        `${cancelled ? "host run was cancelled and " : ""}result will not ` +
        `be reported because the control plane requeued it.`,
      );
    };
    /**
     * One renewal. STRUCTURALLY INCAPABLE OF ENDING THE RENEWAL CHAIN, and
     * that is the whole reason it is shaped this way.
     *
     * This used to reschedule only on the two paths it recognised -- a clean
     * beat and a non-LeaseLost transport error. Anything else thrown anywhere
     * in here (a host logger that raises, a customer transport that rejects
     * with something exotic, a cancel seam that throws twice) escaped as a
     * rejected promise from a `setTimeout` callback: the lease stopped being
     * renewed with nothing logged, the control plane's reaper wrote
     * `abandoned` / `deadline_exceeded` over the rollout that was still
     * running, and no report was ever accepted. That is the original incident,
     * reproduced from one unexpected exception type. Worse here than in the
     * Python SDK, in fact: an unhandled rejection is fatal to the whole
     * process under Node's default policy, so it can take the customer's
     * gateway down rather than one lease.
     *
     * So: a beat that fails is treated exactly like a transient failure --
     * the next beat is already due, and a beat that raises is not evidence the
     * lease is gone. Only a LeaseLost stops the chain -- or a lease the
     * control plane states at the rollout's deadline, which no beat can extend.
     */
    const beat = async () => {
      if (state.stopped) return;
      state.timer = null;
      try {
        const answer = await transport.heartbeat(rollout);
        // THE LEASE IS AT THE DEADLINE: no beat can carry it further. The
        // control plane caps a lease at the rollout's `deadline_at`, and the
        // only other answer a beat gets, lease_lost, needs a lease that
        // lapsed, which cannot happen before the deadline -- by which time
        // the deadline timer has stopped the rollout. Beating on was a POST
        // per interval for nothing, in every tenant. The chain ends here; the
        // state stays until the rollout does. The Python runner's
        // `_next_beat_at`.
        const expires = Number(answer?.lease_expires_ts);
        if (!state.stopped && Number.isFinite(expires)
            && Number.isFinite(rollout.deadlineTs) && rollout.deadlineTs > 0
            && expires >= rollout.deadlineTs - LEASE_AT_DEADLINE_SLACK_S) {
          return;
        }
      } catch (err) {
        // Stopped while the request was out (reported, given back, or
        // superseded): its answer is about a rollout this session no longer
        // runs, and acting on it is the incident `onLeaseLost` describes.
        if (state.stopped) return;
        try {
          if (err instanceof LeaseLost || err?.name === "LeaseLost") {
            await onLeaseLost();
          } else {
            note(
              `[agent-flywheel] could not renew rollout ${rollout.rolloutId}; the ` +
              `next scheduled heartbeat will retry: ${err?.message ?? err}`,
            );
          }
        } catch (guardErr) {
          // NAMES WHICH OF THE TWO ACTUALLY HAPPENED. A lease-loss handler
          // that fails partway has already stopped the chain, and telling an
          // operator "still being renewed" in that case is one wrong cause for
          // two opposite states.
          note(
            `[agent-flywheel] rollout ${rollout.rolloutId}'s heartbeat failure ` +
            `handler itself failed (${guardErr?.message ?? guardErr}); renewal ` +
            `${state.stopped ? "has stopped" : "continues"}.`,
          );
        }
      }
      schedule();
    };
    schedule();
  }

  /**
   * Give the work back, typed, and stop tracking it.
   *
   * ALWAYS TYPED. An abandon is "do not train on this" -- a substrate fault --
   * not a low score. Reporting an undeliverable rollout as a zero-reward one
   * would teach the policy that its own behaviour caused an outcome it never
   * participated in.
   */
  async function giveBack(sessionKey, rollout, reason, detail) {
    stopHeartbeat(sessionKey);
    clearDeadline(sessionKey);
    inFlight.delete(sessionKey);
    dropTrajectory(rollout);
    leases.release(rollout);
    try {
      modelCalls?.abandon?.(sessionKey);
    } catch {
      /* measurement cleanup must not keep a lease from being returned */
    }
    try {
      await transport.abandon(rollout, { reason, detail });
    } catch (err) {
      logger?.warn?.(
        `[agent-flywheel] could not abandon rollout ${rollout.rolloutId}; its ` +
        `lease will lapse on its own: ${err?.message ?? err}`,
      );
    }
  }

  /** Record a rollout as running in `sessionKey`, so `onAgentEnd` reports it. */
  function track(sessionKey, rollout) {
    // An outcome file already there was written before this rollout ran --
    // by an episode that never reached `onAgentEnd` -- and is not its grade.
    takeReportedOutcome(env?.[TRAJECTORY_DIR_ENV]);
    // A FRESH, EMPTY trajectory: a re-claim of the same rollout must not
    // inherit an earlier attempt's calls, and an attempt that makes none is
    // then read back as `[]` -- observed zero -- rather than as no file.
    const dir = trajectoryOf(rollout);
    if (dir) {
      try {
        rmSync(dir, { recursive: true, force: true });
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, TOOL_CALLS_FILENAME), "", "utf8");
      } catch (err) {
        logger?.warn?.(
          `[agent-flywheel] rollout ${rollout.rolloutId}'s trajectory could ` +
          `not be prepared (${err?.message ?? err}); its tool calls will be ` +
          `reported as not observed.`);
        dropTrajectory(rollout);
      }
    }
    inFlight.set(sessionKey, rollout);
    startHeartbeat(sessionKey, rollout);
    // THE SERVER'S DEADLINE, honoured: the run is stopped and reported
    // `deadline_exceeded` REPORT_MARGIN_MS before it, while the lease is
    // still good, as the Python runner stops its child short of it. It used
    // to be parsed and read nowhere, so a rollout ran past its budget and
    // its report chased a row the reaper had already swept.
    clearDeadline(sessionKey);
    if (Number.isFinite(rollout?.deadlineTs) && rollout.deadlineTs > 0) {
      const delay = Math.max(0, rollout.deadlineTs * 1000 - REPORT_MARGIN_MS - now());
      try {
        deadlines.set(sessionKey, heartbeatScheduler(() => {
          deadlines.delete(sessionKey);
          expire(sessionKey, rollout).catch(() => {});
        }, delay));
      } catch {
        /* no timer: the lease and the reaper still bound it */
      }
    }
    try {
      modelCalls?.begin?.(sessionKey);
    } catch {
      /* the result will be reported without an attested count */
    }
  }

  /**
   * `subagent_spawned`: a session spawned a subagent. When the spawner is a
   * rollout's session (or a subagent of one), that rollout's answer now
   * depends on a model the rollout did not sample: the subagent's session
   * is not the rollout's, so its calls resolve to the host's own model, and
   * its result feeds the rollout's answer. Training on that as the policy's
   * own output would be training on mixed-policy text.
   *
   * REFUSED, NOT ROUTED. The parent is identifiable only here -- the host's
   * subagent session key is `agent:<id>:subagent:<uuid>` and carries no
   * parent, and neither do the model and session hooks' contexts -- and the
   * host fires this AFTER it has started the subagent's run, so its first
   * model call can resolve before this names its parent: routing would be
   * best effort, and a half-routed subagent is still mixed policy. So the
   * rollout's model-call count is marked unattestable with this cause
   * (`modelCalls.markUncertain`): its result is reported without
   * `llm_call_count`, which the control plane reconciles against what its
   * gateway observed and holds out of training as `llm_calls_unobserved`.
   * Said once per rollout. Returns whether the spawn was a rollout's.
   */
  function onSubagentSpawned(event, ctx = {}) {
    const child = ctx?.childSessionKey ?? event?.childSessionKey;
    const requester = ctx?.requesterSessionKey ?? event?.requesterSessionKey;
    if (!child || !requester) return false;
    const root = inFlight.has(requester) ? requester : subagentOf.get(requester);
    const rollout = root === undefined ? undefined : inFlight.get(root);
    if (!rollout) return false;
    subagentOf.delete(child);
    subagentOf.set(child, root);
    while (subagentOf.size > 1024) subagentOf.delete(subagentOf.keys().next().value);
    const reason = `the rollout spawned subagent session ${child}, whose model ` +
      `calls run on the host's own model, not the rollout's`;
    try { modelCalls?.markUncertain?.(root, reason); } catch { /* evidence */ }
    if (!subagentSaid.has(rollout)) {
      subagentSaid.add(rollout);
      try {
        logger?.warn?.(
          `[agent-flywheel] rollout ${rollout.rolloutId}: ${reason}. Its result ` +
          `is reported without llm_call_count, so the control plane holds it ` +
          `out of training (llm_calls_unobserved) rather than train on output ` +
          `another model shaped.`);
      } catch { /* telemetry */ }
    }
    return true;
  }

  /** Generic adapter seam: one host-proven provider invocation began. */
  function onModelCallStarted(event, ctx = {}) {
    try {
      return modelCalls?.observeStarted?.(event, ctx) === true;
    } catch {
      return false;
    }
  }

  /** Generic adapter seam: the same host-proven provider invocation ended. */
  function onModelCallEnded(event, ctx = {}) {
    try {
      return modelCalls?.observeEnded?.(event, ctx) === true;
    } catch {
      return false;
    }
  }

  /**
   * Bind the host's active run to its lease, and stop a queued turn whose
   * lease was revoked before it reached model submission.
   */
  function onBeforeAgentRun(_event, ctx = {}) {
    const sessionKey = ctx?.sessionKey ?? ctx?.sessionId;
    if (!sessionKey) return undefined;
    if (blockNextRun.delete(sessionKey) || revokedRuns.has(sessionKey)) {
      return {
        outcome: "block",
        reason: "the PerceptEye rollout lease was lost before this run started",
        message: "This training rollout expired before it started. Please retry.",
        category: "percepteye_lease_lost",
      };
    }
    if (inFlight.has(sessionKey)) {
      const runId = ctx?.runId;
      activeRuns.set(
        sessionKey,
        typeof runId === "string" && runId ? runId : null,
      );
    }
    return undefined;
  }

  /**
   * OpenClaw does not expose a background active-run abort to ordinary
   * plugins. Once a lease is revoked, fence all subsequent tool side effects
   * from that run even when the model loop takes time to unwind.
   */
  function onBeforeToolCall(event, ctx = {}) {
    const sessionKey = ctx?.sessionKey ?? ctx?.sessionId;
    if (!sessionKey || !revokedRuns.has(sessionKey)) return undefined;
    const revokedRunId = revokedRuns.get(sessionKey);
    const observedRunId = event?.runId ?? ctx?.runId;
    if (
      revokedRunId && typeof observedRunId === "string" && observedRunId
      && observedRunId !== revokedRunId
    ) return undefined;
    return {
      block: true,
      blockReason:
        "PerceptEye rollout lease was revoked; post-revocation side effects are blocked",
    };
  }

  async function onSessionStart(event) {
    const sessionKey = event?.sessionKey ?? event?.sessionId;
    if (
      !sessionKey || blockNextRun.has(sessionKey)
      || inFlight.has(sessionKey) || claiming.has(sessionKey)
      // A subagent's session is part of the run that spawned it, never a
      // rollout of its own: claiming here would hand it a whole episode and
      // grade the subagent's answer as the agent's.
      || isSubagentSessionKey(sessionKey)
    ) {
      return null;
    }
    // Reserved SYNCHRONOUSLY, before the first await, so a second event for
    // this session cannot slip past the guard while the claim is in flight.
    if (!reserve()) return null;
    claiming.add(sessionKey);
    try {
      return await claimAndDeliver(sessionKey);
    } finally {
      claiming.delete(sessionKey);
      endedWhileClaiming.delete(sessionKey);
      release();
    }
  }

  /**
   * THE ONE CLAIM SEAM. Both lanes reach the control plane through this.
   *
   * DRAIN BEFORE CLAIM, because a result already produced is worth more than
   * the next rollout: the work is done, the agent's time is spent, and the
   * only thing standing between it and a graded row is one POST. Claiming more
   * work while a finished result sits on disk is how an outage becomes a
   * backlog.
   *
   * This is where it lives rather than in each caller because there were two
   * callers and a third would have been written without it. `unattended.js`
   * used to hold its own `transport.claim`; it calls this now, so "every claim
   * drains first" is a property of the code rather than of remembering.
   */
  async function claim(maxRollouts = 1) {
    if (handBackDue) {
      // A stopped process left these CLAIMED; given back first, so the
      // control plane requeues them now rather than when their leases lapse.
      try {
        handBackDue = await leases.handBack(
          (rollout, opts) => transport.abandon(rollout, opts));
      } catch {
        handBackDue = false;    // housekeeping, never a reason not to claim
      }
    }
    try {
      await spool.drain();
    } catch (err) {
      // NAMED AS ITSELF. Folding this into the claim failure below would tell
      // an operator the control plane was unreachable when what failed was the
      // local outbox, which is a different thing to go and look at.
      logger?.warn?.(
        `[agent-flywheel] the outbox drain failed (${err?.message ?? err}); ` +
        `held results stay on disk and are retried by the background flush ` +
        `and before the next claim.`,
      );
    }
    const answer = await transport.claim(maxRollouts);
    // Written down BEFORE anything runs, so a process that stops from here
    // on leaves what the next start hands back. Every path that settles a
    // rollout releases it.
    for (const rollout of Array.isArray(answer?.rollouts) ? answer.rollouts : []) {
      leases.hold(rollout);
    }
    // PAST ITS DEADLINE WHEN IT ARRIVED -- a backlog, a slow claim, a clock
    // that moved -- is handed straight back, in this one seam both lanes
    // claim through, rather than run on work the server has given up on.
    const rollouts = Array.isArray(answer?.rollouts) ? answer.rollouts : [];
    const runnable = [];
    for (const rollout of rollouts) {
      if (!pastDeadline(rollout)) {
        runnable.push(rollout);
        continue;
      }
      leases.release(rollout);
      try {
        await transport.abandon(rollout, {
          reason: "deadline_exceeded",
          detail: "deadline had already passed when claimed",
        });
      } catch (err) {
        logger?.warn?.(
          `[agent-flywheel] could not hand back rollout ${rollout.rolloutId}, ` +
          `claimed past its deadline; its lease will lapse on its own: ` +
          `${err?.message ?? err}`);
      }
    }
    return runnable.length === rollouts.length ? answer : { ...answer, rollouts: runnable };
  }

  async function claimAndDeliver(sessionKey) {
    let claimed;
    try {
      claimed = await claim(1);
    } catch (err) {
      // A control plane that cannot be reached must never break the agent.
      // No rollout is delivered and the session runs as an ordinary one.
      logger?.warn?.(
        `[agent-flywheel] could not claim a rollout: ${err?.message ?? err}`,
      );
      return null;
    }
    const rollout = claimed?.rollouts?.[0];
    if (!rollout) return null;
    if (endedWhileClaiming.has(sessionKey)) {
      // THE SESSION ENDED WHILE THIS WAS BEING CLAIMED. `onSessionEnd` found
      // nothing in flight to give back, so tracking it now would start a
      // heartbeat renewing a lease for a session that will never run it --
      // forever. It goes back at once, and nothing is started.
      await giveBack(
        sessionKey, rollout, "entrypoint_error",
        "the session ended while the rollout was being claimed, so it was " +
        "never delivered",
      );
      return null;
    }

    const text = taskText(rollout);
    // Checked BEFORE sending, because over the ceiling the host returns
    // `enqueued:false` with no reason and the task would look delivered-then-
    // rejected rather than too big.
    if (Buffer.byteLength(text, "utf8") > MAX_INJECTION_BYTES) {
      await giveBack(
        sessionKey, rollout, "substrate_unavailable",
        `task is ${Buffer.byteLength(text, "utf8")} bytes; this host caps a ` +
        `next-turn injection at ${MAX_INJECTION_BYTES}`,
      );
      return null;
    }

    track(sessionKey, rollout);

    let result;
    try {
      result = await enqueue({
        sessionKey,
        text,
        // The rollout id, so a retried claim of the SAME rollout cannot
        // deliver the task twice into one session. The host dedupes on this.
        idempotencyKey: `percepteye-rollout-${rollout.rolloutId}`,
        placement: "prepend_context",
      });
    } catch (err) {
      await giveBack(
        sessionKey, rollout, "entrypoint_error",
        `the host refused the task injection: ${err?.message ?? err}`,
      );
      return null;
    }

    if (!result?.enqueued) {
      // The agent will never see this task, so the rollout must go back now.
      // Holding it until the lease lapses helps nobody and makes the queue
      // look busier than it is.
      await giveBack(
        sessionKey, rollout, "entrypoint_error",
        "the host declined to queue the task for the next turn, so the agent " +
        "never received it (check " +
        "plugins.entries.agent-flywheel.hooks.allowPromptInjection)",
      );
      return null;
    }

    logger?.info?.(
      `[agent-flywheel] rollout ${rollout.rolloutId} delivered to session ` +
      `${sessionKey}; it runs on the next turn.`,
    );
    return rollout;
  }

  /**
   * The rollout's deadline (less the report margin) arrived before its
   * answer. Stop it and report it `deadline_exceeded` -- the Python runner's
   * timed-out result: no answer, an exclusion naming the budget, and the
   * tool calls it made -- through the same durable delivery as any result.
   * The run is fenced and cancelled exactly as a lost lease's is, because
   * whatever it does next is no longer this rollout.
   */
  async function expire(sessionKey, rollout) {
    if (inFlight.get(sessionKey) !== rollout || reporting.get(sessionKey) === rollout) {
      return null;
    }
    inFlight.delete(sessionKey);
    reporting.set(sessionKey, rollout);
    try {
      const runStarted = activeRuns.has(sessionKey);
      const runId = activeRuns.get(sessionKey) ?? undefined;
      activeRuns.delete(sessionKey);
      if (!runStarted) blockNextRun.add(sessionKey);
      else revokedRuns.set(sessionKey, runId ?? null);
      // THE CALLS ANSWERED UP TO THE CUT, read before the run is cancelled:
      // the Python runner reports the count its cut reached the same way
      // (the in-process cut, and a killed child's `policy_calls.json`). A
      // call still in flight was never answered and is not in it.
      const measured = cutModelCalls(sessionKey, runId);
      if (cancel) {
        try { await cancel({ sessionKey, runId, rollout }); } catch { /* fenced anyway */ }
      }
      const trajectory = readTrajectory(trajectoryOf(rollout));
      // WHAT THE AGENT HAD SAID BY THE CUT: its own file (outcome.json), and
      // the checks it recorded as they landed. A run cut off returns nothing,
      // and these are what say how far it got.
      const stated = takeReportedOutcome(env?.[TRAJECTORY_DIR_ENV]);
      try {
        logger?.warn?.(
          `[agent-flywheel] rollout ${rollout.rolloutId} reached its deadline ` +
          `without an answer; reporting it deadline_exceeded.`);
      } catch { /* telemetry */ }
      const delivered = await spool.deliver(rollout, {
        ...stated,
        ...withRecordedChecks(stated, trajectoryOf(rollout)),
        finalText: "",
        exclusion: {
          reason: "deadline_exceeded",
          detail: `no answer ${REPORT_MARGIN_MS / 1000}s before the rollout's deadline`,
        },
        // The SDK ended this episode, and says so: never no termination.
        termination: stateTheCut(
          stated.termination,
          `the SDK stopped the agent ${REPORT_MARGIN_MS / 1000}s before the ` +
          `rollout's deadline, to report it`),
        toolCalls: trajectory.calls ?? undefined,
        toolCallsOmittedCount: trajectory.calls === null
          ? undefined : trajectory.malformed,
        llmCallCount: measured.count ?? undefined,
        // NEVER A SILENT NULL: only a cut with no answered call to count says
        // so, with the counter's own cause.
        events: measured.count === null
          ? [uncountedEvent(
            `the rollout was stopped at its deadline: ${measured.reason}`,
            countedThrough)]
          : undefined,
      });
      return delivered ? rollout : null;
    } finally {
      if (reporting.get(sessionKey) === rollout) reporting.delete(sessionKey);
      stopHeartbeat(sessionKey);
      dropTrajectory(rollout);
      leases.release(rollout);
    }
  }

  /**
   * The model calls a rollout cut at its deadline had answered, consumed
   * (`modelCalls.cut`). A counter without `cut` (a custom one) or one that
   * throws yields no count, and says why.
   */
  function cutModelCalls(sessionKey, runId) {
    let measured;
    try {
      measured = typeof modelCalls?.cut === "function"
        ? modelCalls.cut(sessionKey, runId ?? null)
        : null;
    } catch (err) {
      measured = {
        count: null, reason: `the model-call observer failed: ${err?.message ?? err}`,
      };
    }
    if (measured === null || typeof measured !== "object") {
      try { modelCalls?.abandon?.(sessionKey); } catch { /* evidence cleanup */ }
      return { count: null, reason: "no model-call observer could read a count at the cut" };
    }
    if (measured.count !== null
        && (!Number.isInteger(measured.count) || measured.count < 0)) {
      return { count: null, reason: "the model-call observer returned an invalid count" };
    }
    return measured;
  }

  /**
   * The agent finished. Report the answer.
   *
   * `PluginHookAgentEndEvent` carries no session key -- it is
   * `{runId, messages, success, error, durationMs}` -- so the key comes from
   * the hook CONTEXT, which is `PluginHookSessionContext`.
   *
   * THIS FIRES PER ATTEMPT, NOT PER TURN. A host that retries a failed attempt
   * emits it again, so the FIRST attempt is the one reported: the rollout is
   * removed from `inFlight` here, and a later attempt finds nothing and
   * reports nothing. That is deliberate -- reporting twice would be worse --
   * but it does mean a rollout whose first attempt failed and whose retry
   * succeeded is reported as the failure. Written down rather than left to be
   * discovered from a confusing reward curve; reporting the final outcome
   * instead needs a per-turn signal this hook does not carry.
   */
  async function onAgentEnd(event, ctx) {
    const sessionKey = ctx?.sessionKey ?? ctx?.sessionId;
    const rollout = sessionKey ? inFlight.get(sessionKey) : null;
    if (sessionKey && rollout) reporting.set(sessionKey, rollout);
    if (sessionKey) {
      activeRuns.delete(sessionKey);
      revokedRuns.delete(sessionKey);
    }
    if (!rollout) return null;
    inFlight.delete(sessionKey);
    clearDeadline(sessionKey);

    if (event?.success === false) {
      // The agent RAN and failed. That is a real attempt and exactly what
      // training must see, so it is REPORTED, not abandoned -- the two are
      // opposite handling and sharing one label is how a real failure gets
      // triaged as a substrate fault.
      logger?.info?.(
        `[agent-flywheel] rollout ${rollout.rolloutId} ran and failed; reporting it.`,
      );
    }

    // THE AGENT'S FUNCTION THREW. Only the framework lane says so (`thrown`,
    // the error as `Name: message`): there this package called the function
    // itself and caught it. Reported as the Python runner reports an
    // entrypoint that raised (`runner.py`): `success: false` whatever a file
    // says, and excluded `entrypoint_error`, so a crash in the agent's code
    // is never trained as a task the policy failed. A host's own
    // `success: false` carries no `thrown` and is reported as before.
    const thrown = typeof event?.thrown === "string" ? event.thrown : null;
    const finalText = lastAssistantText(event?.messages);
    let modelCallMeasurement;
    try {
      modelCallMeasurement = modelCalls?.finish?.(sessionKey, event, ctx);
    } catch (err) {
      modelCallMeasurement = {
        count: null,
        reason: `the model-call observer failed: ${err?.message ?? err}`,
      };
    }
    modelCallMeasurement ??= {
      count: null,
      reason: "no independent model-call observer was configured",
    };
    if (
      modelCallMeasurement.count !== null
      && (!Number.isInteger(modelCallMeasurement.count)
        || modelCallMeasurement.count < 0)
    ) {
      modelCallMeasurement = {
        count: null,
        reason: "the model-call observer returned an invalid count",
      };
    }
    if (modelCallMeasurement.count === null && !warnedMissingModelCallCount) {
      warnedMissingModelCallCount = true;
      logger?.warn?.(
        `[agent-flywheel] rollout ${rollout.rolloutId} has no exact, independently ` +
        `observed model-call count (${modelCallMeasurement.reason}); it will be ` +
        `reported without llm_call_count and is ineligible for verified ` +
        `on-policy training.`,
      );
    }
    // THE AGENT'S OWN GRADE, from `$PERCEPTEYE_TRAJECTORY_DIR/outcome.json`:
    // reward, success, checks, termination and seeds as its environment
    // stated them. The Python runner has read this file for a command agent
    // all along (`runner.py _attach_reported_outcome`); this lane had no
    // reader, so an agent driven from here could never be scored by its own
    // environment. Same rules, one table (`wire.js reportedOutcome`).
    const stated = takeReportedOutcome(env?.[TRAJECTORY_DIR_ENV]);
    // THE CALLS THE RECORDER OBSERVED in this rollout's session, read by the
    // reader every lane uses (`readTrajectory`, the Python runner's
    // `_attach_trajectory`): `null` when there is no trajectory to read, `[]`
    // for one that recorded none, and every unparseable line counted into
    // `tool_calls_omitted_count`, which forbids the training grade. This lane
    // declares `reports_tool_calls: true` at registration -- which tells the
    // control plane not to refuse it for reporting none -- and used to send
    // none.
    const trajectory = readTrajectory(trajectoryOf(rollout));
    try {
      // SPOOLED BEFORE IT IS SENT, and never merely awaited. `deliver` writes
      // the outcome to the outbox before the first network call and settles
      // the file on the answer, so a control plane that is down, a key without
      // the report scope, and a process killed mid-POST all end with the
      // result on disk and an operator told where -- instead of one warning
      // and a rollout the reaper marks `abandoned` twenty minutes later. It
      // does not throw: the failure IS the return value.
      const delivered = await spool.deliver(rollout, {
        ...stated,
        // The checks it recorded as they landed, when its file states none.
        ...withRecordedChecks(stated, trajectoryOf(rollout)),
        finalText,
        // `undefined` -- not reported -- when there is no trajectory, never
        // a `[]` this function did not read.
        toolCalls: trajectory.calls ?? undefined,
        toolCallsOmittedCount: trajectory.calls === null
          ? undefined : trajectory.malformed,
        //
        // A value this lane already has is not replaced by the file's: the
        // host saying the run succeeded stands; otherwise the environment's
        // own verdict; otherwise a run the host says FAILED is reported as
        // `success: false` -- as the Python runner reports an agent that
        // raised -- never as no verdict at all.
        success: thrown !== null ? false : event?.success === true
          ? true
          : (stated.success ?? (event?.success === false ? false : undefined)),
        ...(thrown === null
          ? {} : { exclusion: { reason: "entrypoint_error", detail: thrown } }),
        // Counted from the host's provider-call lifecycle and reconciled by
        // run/call ids. Never copied from the control plane's gateway.
        llmCallCount: modelCallMeasurement.count ?? undefined,
        // NEVER A SILENT NULL: a rollout reported without a count says why,
        // and what was watched. And a call still in flight when the agent
        // ended, which is not in the count, is named, never dropped.
        events: endEvents(modelCallMeasurement, countedThrough),
        // SDK-reconciled execution identity only. The tracker returns null on
        // absent/incomplete adapter evidence or a mixed run, and this lane
        // never manufactures policy identity from the current serving config.
        agentFingerprint: (
          executionIdentity?.consumeFingerprintFor?.(event, ctx)
          ?? executionIdentity?.fingerprintFor?.(event, ctx)
          ?? undefined
        ),
      });
      // `null` still means "the control plane does not have this yet", which
      // is what every caller already reads it as. What changed is that it no
      // longer means the outcome is gone.
      return delivered ? rollout : null;
    } finally {
      // Keep renewing through the result POST itself; stop only once it has
      // either landed or failed, not merely when the agent produced an answer.
      if (reporting.get(sessionKey) === rollout) reporting.delete(sessionKey);
      stopHeartbeat(sessionKey);
      // Spooled with the outcome before the first send, so the directory is
      // no longer the record of anything.
      dropTrajectory(rollout);
      // Reported, or held in the outbox: settled either way.
      leases.release(rollout);
    }
  }

  /**
   * The session ended with a rollout still in flight, so no answer ever
   * arrived. Give it back rather than reporting an empty result: a report with
   * no final text is a report about nothing, and it would count as a completed
   * rollout.
   *
   * `entrypoint_error`, NOT `cancelled`, and the difference is the whole
   * point of giving it back. `cancelled` is the ONE reason Mission Control
   * never requeues -- `RolloutRepository.abandon` computes
   * `requeue = attempt < max_attempts and reason != "cancelled"` -- so it
   * retires the rollout with its remaining attempts unused. Nothing in this
   * lane is an operator cancelling anything: the ordinary case is a session
   * opened and closed before a second turn, and the task never ran. That is
   * exactly `entrypoint_error` ("the agent could not be STARTED -- nothing
   * ran, so there is nothing to learn from and the work is worth handing
   * back"), which is what the other give-back sites above already use.
   */
  async function onSessionEnd(event) {
    const sessionKey = event?.sessionKey ?? event?.sessionId;
    const rollout = sessionKey ? inFlight.get(sessionKey) : null;
    if (sessionKey) {
      if (claiming.has(sessionKey)) endedWhileClaiming.add(sessionKey);
      activeRuns.delete(sessionKey);
      blockNextRun.delete(sessionKey);
      revokedRuns.delete(sessionKey);
    }
    if (!rollout) return null;
    await giveBack(
      sessionKey, rollout, "entrypoint_error",
      `the session ended (${event?.reason ?? "unknown"}) before the agent ` +
      `answered, so no trajectory was produced`,
    );
    return rollout;
  }

  /**
   * The rollout this driver claimed for a host context's session, or null.
   *
   * What makes a tool call OUR work rather than the customer's: its span
   * carries this rollout's control-plane id. The host's run id names a turn,
   * not a rollout, and stamping it as one told a consumer every call was ours.
   * Keyed exactly as every other hook here keys a session.
   */
  function rolloutFor(ctx = {}) {
    const sessionKey = ctx?.sessionKey ?? ctx?.sessionId;
    return sessionKey ? (inFlight.get(sessionKey) ?? null) : null;
  }

  /**
   * Where the tool recorder writes a call made in `ctx`'s session: that
   * session's rollout's own trajectory, or null when it runs none. THE
   * PRODUCER half of the seam `onAgentEnd` reads (index.js routes the
   * training writer through it).
   */
  function trajectoryDirFor(ctx = {}) {
    return trajectoryOf(rolloutFor(ctx));
  }

  /**
   * Record one check the agent's environment ran on `ctx`'s rollout, as it
   * landed, in that rollout's own trajectory -- THE PRODUCER half of the
   * seam `expire` and `onAgentEnd` read (`withRecordedChecks`). False when
   * the session runs no rollout; THROWS a ContractError on a malformed row.
   */
  function recordCheck(check, ctx = {}) {
    const dir = trajectoryDirFor(ctx);
    if (!dir) return false;
    return appendRecordedCheck(dir, check);
  }

  /**
   * The gateway is stopping: stop every lease renewal and deadline timer.
   * A rollout still in flight is not reported -- its run is going down with
   * the gateway -- and the next start hands it back (`leases.js`); failing
   * that, its lease lapses for the control plane to requeue. Renewing it from
   * a process that is shutting down would hold it instead.
   */
  function stopTimers() {
    for (const sessionKey of [...heartbeats.keys()]) stopHeartbeat(sessionKey);
    for (const sessionKey of [...deadlines.keys()]) clearDeadline(sessionKey);
    // The outbox's background flush too: what it holds stays on disk.
    try { spool.stop?.(); } catch { /* a host's outbox, its own timers */ }
    // What this driver still holds is now a stopped driver's, for a later
    // start (in this process or the next) to hand back.
    leases.close();
  }

  // `track` and `giveBack` are what the UNATTENDED runner needs: it does its
  // own claiming and turn-starting, but reporting and typed abandon must stay
  // in one place, or an unattended rollout and an attended one would end two
  // different ways.
  return {
    onSessionStart, onAgentEnd, onSessionEnd, onBeforeAgentRun,
    onBeforeToolCall, rolloutFor, route, trajectoryDirFor, recordCheck,
    reserve, release,
    addressOf,
    stopTimers,
    onModelCallStarted, onModelCallEnded, onSubagentSpawned,
    inFlight, track, giveBack, heartbeats, activeRuns, blockNextRun,
    revokedRuns, reporting,
    // `claim` is what the UNATTENDED runner claims through -- not
    // `transport.claim` -- so the drain in front of it cannot be skipped by a
    // lane that forgot about it. `outbox` is exposed for diagnostics and for
    // the tests that pin durability.
    claim, outbox: spool,
  };
}

/**
 * The one line a training-mode install logs when Mission Control's half of
 * practice is off, or `null`: read from the registration answer's
 * `practice.missing` (the control plane's `practice_switches`), never
 * inferred here. The Python SDK's `_practice_line`, word for word.
 */
export function practiceLine(answer) {
  const missing = answer?.practice?.missing;
  for (const item of Array.isArray(missing) ? missing : []) {
    if (item?.switch === "practice_consent") {
      const detail = String(item.detail ?? "").trim();
      return (
        "training mode is on, but Mission Control's \"Allow practice runs\" " +
        "is off for this agent, so improvement rounds (Start improving) will " +
        "not send it tasks" + (detail ? `: ${detail}` : ".")
      );
    }
  }
  return null;
}

/**
 * The kind of the event a rollout carries when it is reported with no
 * model-call count: `policy_calls.py UNCOUNTED_EVENT`, one name in both SDKs.
 */
export const LLM_CALLS_UNCOUNTED = "llm_calls_uncounted";

/**
 * What a rollout says about the count it is reported without: never a silent
 * null. `reason` is the counter's own cause; `countedThrough` names what the
 * witness watched (the framework API's HTTP stacks), when there is one.
 */
export function uncountedEvent(reason, countedThrough = null) {
  const through = Array.isArray(countedThrough) ? [...countedThrough] : [];
  const detail = "no policy call to this rollout's model URL was counted" +
    (through.length ? ` through ${through.join(", ")}` : "") + `: ${reason}`;
  return { kind: LLM_CALLS_UNCOUNTED, detail, counted_through: through };
}

/**
 * The kind of the event a rollout carries when calls it started were still
 * in flight when the agent ended: `policy_calls.py IN_FLIGHT_EVENT`, one
 * name in both SDKs.
 */
export const LLM_CALLS_IN_FLIGHT = "llm_calls_in_flight";

/**
 * What a rollout says about calls it started and the agent did not wait
 * for: they were not answered when it ended, so they are not in
 * `llm_call_count` and void nothing in it. Said because the gateway may
 * still answer and record one, and the counts then disagree.
 */
export function inFlightEvent(inFlight) {
  return {
    kind: LLM_CALLS_IN_FLIGHT,
    detail: `${inFlight} policy call(s) were still in flight when the agent ` +
      "ended; they are not in llm_call_count",
    in_flight: inFlight,
  };
}

/**
 * The count events of a rollout the agent ENDED (not the deadline cut):
 * `llm_calls_uncounted` when there is no count, `llm_calls_in_flight` when
 * the measurement names unended calls (a positive integer `inFlight`).
 * `undefined` when there is nothing to say.
 */
export function endEvents(measured, countedThrough) {
  const events = [];
  if (measured.count === null) {
    events.push(uncountedEvent(measured.reason, countedThrough));
  }
  if (Number.isInteger(measured.inFlight) && measured.inFlight > 0) {
    events.push(inFlightEvent(measured.inFlight));
  }
  return events.length ? events : undefined;
}

/**
 * A rollout the SDK cut off at its deadline ended at its time limit, and its
 * termination says so: `time_limit`, stated by the SDK, with what the agent
 * had itself said of its ending (`stated`, a termination it wrote before the
 * cut) kept in the detail, never dropped. `runner.py _state_the_cut`, the
 * same statement.
 */
export function stateTheCut(stated, cut) {
  let detail = cut;
  if (stated && typeof stated === "object" && TERMINATION_CLASSES.includes(stated.class)) {
    detail = `${cut}; the agent reported ${stated.class} (${stated.detail || "no detail"})`;
  }
  return { class: "time_limit", detail: detail.slice(0, 500) };
}

/**
 * The checks a report carries: what the agent's own file stated whole
 * (`stated.checks`, from outcome.json) wins; otherwise the ones it recorded
 * as they landed (`readRecordedChecks`), with every line that could not be
 * read counted into `checksDropped`. `runner.py _attach_recorded_checks`.
 */
function withRecordedChecks(stated, dir) {
  if (stated.checks !== undefined) return {};
  const { checks, unreadable } = readRecordedChecks(dir);
  const out = {};
  if (checks) out.checks = checks;
  if (unreadable) out.checksDropped = (stated.checksDropped ?? 0) + unreadable;
  return out;
}

/**
 * Subscribe the driver. CALLED ONLY IN TRAINING MODE.
 *
 * Returns `null` when this install must not drive, having said why once. The
 * caller does not branch on mode -- `index.js` decides that -- so there is one
 * place where "may this install claim work" is answered. An install that does
 * not drive still declares the configured `rules` when it has a transport;
 * with no handle to carry the outcome, its log line is the record.
 */
export function registerRolloutDriver(api, {
  config, transport, pluginId, logger = null, executionIdentity = null,
  // A PARAMETER, matching `resolveConfig` and `captureRoot` rather than
  // inventing a second convention: it is the one thing that decides where
  // undelivered results are held (PERCEPTEYE_HOME), and a read of the global
  // here would be untestable without mutating the process's environment.
  env = process.env,
  declaration = null,
  // The clock and the jitter source the registration retry is paced by.
  now = () => Date.now(),
  random = Math.random,
  // A HOST THAT STARTS ITS OWN TURNS. The framework API (`flywheel.js`) runs
  // the customer's agent function itself, so it hands its turn starter and
  // its run canceller here instead of the OpenClaw cron seam and the
  // next-turn injection. Everything else -- registration, claim, heartbeat,
  // deadline, outbox, report -- is this one lane, never a copy of it.
  startTurn = null,
  cancel = null,
  // The HTTP stacks the host's model-call witness watches, named on a rollout
  // reported with no count (`uncountedEvent`). The framework API's; null for
  // a host whose counter is fed by its own hooks.
  countedThrough = null,
  // Who is registering (capture.js `registerTurnCapture` says why one value).
  hostIdentity = OPENCLAW_HOST,
}) {
  if (startTurn !== null && typeof startTurn !== "function") {
    throw new ConfigurationError("startTurn must be a function when supplied");
  }
  // THE CONFIGURED `rules` ON A LANE THAT DOES NOT DRIVE. What stops this
  // install claiming -- the conversation-access opt-in, an injection API --
  // is not what the rulebook route needs: that is a key and a client, and the
  // Product comes from this agent's binding, not from a worker row (the
  // production lane declares them whatever its registration's outcome, for
  // the same reason). So with a transport they are declared here, at once, by
  // the one step (`declareRulebook`, which never rejects and logs what
  // happened); without one they were never sent, and that is said by the
  // sentence every such path uses (`rulesNeverSent`). No handle carries it:
  // this function returns none on either path below.
  const declareWithoutDriving = () => {
    if (transport) {
      declareRulebook({ transport, rules: config?.rules, pluginId, logger });
      return;
    }
    const unsent = rulesNeverSent(config?.rules, "no API key is configured");
    if (unsent) logger?.info?.(`[${pluginId}] ${unsent}`);
  };
  const verdict = driveVerdict(config, api, pluginId);
  if (!verdict.canDrive) {
    logger?.info?.(`[${pluginId}] not claiming rollouts: ${verdict.reason}`);
    declareWithoutDriving();
    return null;
  }
  const enqueueFn = api?.session?.workflow?.enqueueNextTurnInjection
    ?? api?.enqueueNextTurnInjection;
  // A host that starts its own turns needs no injection: nothing is ever
  // delivered into a turn somebody else started.
  if (startTurn === null && typeof enqueueFn !== "function") {
    logger?.warn?.(
      `[${pluginId}] this host exposes no next-turn injection API, so a ` +
      `claimed task could not be delivered to the agent. Not claiming.`,
    );
    declareWithoutDriving();
    return null;
  }

  // THE ROUTE TO THE CHECKPOINT BEING TRAINED, opened before anything is
  // claimed. A rollout that cannot be pointed at its own gateway would run on
  // this host's configured model and be scored as the checkpoint's -- data
  // that teaches the policy about a model it is not -- so a host that will
  // not register the provider gets no rollouts, and is told why.
  let driver = null;
  const routeRefusal = registerFlywheelProvider(api, {
    answer: () => driver?.route,
    hint: `Supplied for you in training mode: a rollout session authenticates ` +
      `to its own per-rollout gateway with ${ROLLOUT_KEY_ORIGIN}.`,
  });
  if (routeRefusal) {
    logger?.warn?.(
      `[${pluginId}] not claiming rollouts: ${routeRefusal}. A rollout must ` +
      `sample through its own gateway (the checkpoint being trained); on ` +
      `this host's own model it would be scored as something it is not.`,
    );
    declareWithoutDriving();
    return null;
  }

  // Registration starts without blocking because OpenClaw requires plugin
  // registration itself to return synchronously. The first claim in either
  // lane awaits this one cached attempt, so no rollout can be leased before
  // compatibility was checked and the worker was authenticated and recorded.
  const registrationFingerprint = executionIdentity?.registrationFingerprint;
  const registrationDescription = executionIdentity?.registrationDescription;
  const registrationSpec = {
    agent_id: config.agentId,
    mode: "rollout",
    sdk: SDK_UA,
    contract_version: CONTRACT_VERSION,
    reports_tool_calls: true,
    isolation: "inprocess",
    concurrency: 1,
    input_shape: "text",
    entrypoint: hostIdentity.entrypoint,
  };
  // CONSENT, asked as the Python SDK's serve() asks it. Refused, the key is
  // OMITTED, which the control plane records as the customer's opt-out
  // (`disabled`). Given: a startup observation is optional -- when an adapter
  // can provide one, the same immutable exact evidence drives both discovery
  // and the execution digest registration sends before the first claim -- and
  // what the operator declared (`describe`) wins over it where given. With
  // neither, null says discovery ran but was unreadable; it never invents a
  // worker identity, and a declaration never anchors one (index.js withholds
  // the fingerprint).
  const consented = config.introspect !== false;
  if (consented) {
    registrationSpec.discovered_agent = applyDeclaration(declaration, {
      reflected: registrationDescription ?? null,
      agentName: config.agentId,
      // With nothing observed, the host is still known: OpenClaw, or the
      // framework the framework API was told.
      framework: hostIdentity.framework,
    }) ?? null;
    // Where the agent's API spec is published, when `describe` says
    // (declaration.js): a reference beside the description, never the
    // document. Absent otherwise: an undeclared registration is unchanged.
    Object.assign(registrationSpec, declarationRegistrationFields(declaration));
  }
  // The agent's OWN code (agent-code.js): its entrypoint module tree (or the
  // root the customer pinned), never the SDK release or how widely it is
  // served -- the member of a measurement's identity the description cannot
  // see. Sent only when it could be taken; the trajectories this process
  // writes are not its code. A pinned root that is not there THROWS here,
  // before anything connects: rollouts stop, the warning naming it.
  const code = agentCode({
    env: process.env,
    pinned: pinnedCodeRoot(config.agentCodeRoot, env),
    exclude: process.env.PERCEPTEYE_TRAJECTORY_DIR
      ? [process.env.PERCEPTEYE_TRAJECTORY_DIR] : [],
  });
  if (code.sha256) registrationSpec.agent_code_sha256 = code.sha256;
  // The digest is derived from the description, so the same refusal covers it.
  if (consented && isLowerSha256(registrationFingerprint?.execution_sha256)) {
    registrationSpec.agent_execution_sha256 =
      registrationFingerprint.execution_sha256;
  }
  let registration = null;
  // NOT CACHED FOREVER WHEN THE FAILURE IS TRANSIENT. A control plane that
  // was down or answered 5xx at boot used to disable rollouts for the life
  // of the process -- every later claim awaited the same failed promise --
  // so a deploy that briefly restarted the control plane silently stopped
  // every training worker until somebody restarted it too. A transient
  // failure is now asked again after a jittered, exponentially growing wait
  // (one attempt per wait, however many claims arrive); a refusal still
  // stops, once, as before.
  let registrationFailures = 0;
  let retryAt = null;
  function ensureRegistered() {
    if (registration !== null && !(retryAt !== null && now() >= retryAt)) {
      return registration;
    }
    retryAt = null;
    registration = (async () => {
      if (typeof transport?.health !== "function") {
        throw new ConfigurationError(
          "the rollout transport cannot check control-plane compatibility",
        );
      }
      const health = await transport.health();
      const served = health?.contract_versions_supported
        || [health?.contract_version];
      if (
        !Array.isArray(served)
        || !served.filter(Boolean).includes(CONTRACT_VERSION)
      ) {
        throw new ConfigurationError(
          `control plane speaks ${JSON.stringify(served)}, this SDK speaks ` +
          `${CONTRACT_VERSION}. Upgrade agent-flywheel.`,
        );
      }
      if (typeof transport?.register !== "function") {
        throw new ConfigurationError(
          "the rollout transport cannot register this worker",
        );
      }
      return transport.register(registrationSpec);
    })()
      .then((answer) => {
        // WHAT "THE SAME AGENT" MEANS, said where the operator sees it: the
        // root, how it was decided and how many files it covered. The
        // contract has no field for them, so the line is the record. A root
        // the operator pinned is theirs to know (info); a derived one is
        // said where it is seen (warn), with how to pin it.
        try {
          const say = code.decidedBy === ROOT_SETTING || code.decidedBy === ROOT_ENV
            ? logger?.info : logger?.warn;
          say?.call(logger, `[${pluginId}] ${agentCodeLine(code)}`);
        } catch { /* telemetry */ }
        // Practice takes two switches: this install's mode (training, or
        // this lane would not exist) and Mission Control's "Allow practice
        // runs". The control plane names whichever is off; say it once.
        const line = practiceLine(answer);
        if (line) logger?.warn?.(`[${pluginId}] ${line}`);
        registrationFailures = 0;
        return true;
      })
      .catch((err) => {
        if (registrationFailureIsTransient(err)) {
          registrationFailures += 1;
          const ceiling = Math.min(
            REGISTRATION_RETRY_MAX_MS,
            REGISTRATION_RETRY_BASE_MS * 2 ** (registrationFailures - 1),
          );
          // Jittered, so a fleet that lost the control plane together does
          // not come back to it together.
          const waitMs = Math.round(ceiling * (0.5 + 0.5 * random()));
          retryAt = now() + waitMs;
          try {
            logger?.warn?.(
              `[${pluginId}] rollouts are paused because worker registration ` +
              `failed (${err?.message ?? err}); it is retried in ` +
              `${Math.ceil(waitMs / 1000)}s. Local capture is unaffected.`,
            );
          } catch { /* telemetry */ }
          return false;
        }
        try {
          logger?.warn?.(
            `[${pluginId}] rollouts are disabled for this run because worker ` +
            `registration failed: ${err?.message ?? err}. Local capture is ` +
            `unaffected.`,
          );
        } catch { /* telemetry */ }
        return false;
      });
    return registration;
  }

  // Start now, without awaiting: host registration remains synchronous, while
  // an incompatible or unreachable control plane is diagnosed at startup
  // instead of waiting for a person's first session to reveal it. Every claim
  // still awaits this exact cached promise.
  //
  // THEN THE OPERATOR'S `rules`, once, after the registration attempt and
  // whatever its outcome -- the step the production lane takes
  // (`declareRulebook`), which never rejects. Chained here rather than inside
  // the registration, so no claim waits on it: the rules are the Product's
  // training guidance, not a precondition of this worker's leases.
  let rulebookRefusal = null;
  const rulebook = ensureRegistered()
    .then(() => declareRulebook({
      transport, rules: config.rules, pluginId, logger,
    }))
    .then((refusal) => { rulebookRefusal = refusal; });

  // Both the attended hook and the unattended cron loop call this same claim
  // method. A failed registration looks like an empty queue locally; it never
  // reaches `/rollouts/claim`, and the warning above names the real cause once.
  const registeredTransport = {
    get leaseMs() { return transport.leaseMs; },
    // FORWARDED, because the outbox is keyed by agent: two installs sharing
    // one PERCEPTEYE_HOME would otherwise replay each other's held results.
    // A wrapper that silently dropped it would key every one of them "agent".
    get agentId() { return transport.agentId; },
    async claim(...args) {
      if (!(await ensureRegistered())) {
        return { rollouts: [], pollAfterMs: 5_000 };
      }
      return transport.claim(...args);
    },
    report: (...args) => transport.report(...args),
    abandon: (...args) => transport.abandon(...args),
    heartbeat: (...args) => transport.heartbeat(...args),
  };

  driver = createRolloutDriver({
    transport: registeredTransport,
    enqueue: typeof enqueueFn === "function"
      ? (injection) => enqueueFn.call(api.session?.workflow ?? api, injection)
      : () => {
        throw new ConfigurationError(
          "this host starts its own rollout turns; nothing is injected");
      },
    cancel,
    logger,
    executionIdentity,
    env,
    // `reports_tool_calls: true` is declared above, so the calls are read
    // back and sent. The caller routes its tool recorder through
    // `driver.trajectoryDirFor` (index.js does).
    recordsToolCalls: true,
    // The number registration declared, so the gate holds what was promised.
    concurrency: registrationSpec.concurrency,
    countedThrough,
  });

  // Failures are swallowed at the boundary: a telemetry plugin must never be
  // able to break the agent it is measuring.
  // The catch itself cannot reject: a host logger that throws there would
  // otherwise be an unhandled rejection, fatal to the gateway under Node's
  // default policy.
  const safe = (fn) => (event, ctx) => {
    Promise.resolve()
      .then(() => fn(event, ctx))
      .catch((err) => {
        try {
          logger?.warn?.(`[${pluginId}] rollout hook failed: ${err?.message ?? err}`);
        } catch { /* telemetry */ }
      });
  };

  // Routing returns its decision, so it is not behind `safe`, which discards
  // what a handler returns.
  subscribeModelResolve(api, (event, ctx) => driver.route.handleModelResolve(event, ctx));
  api.on(SESSION_START, safe(driver.onSessionStart));
  api.on(AGENT_END, safe(driver.onAgentEnd));
  api.on(SESSION_END, safe(driver.onSessionEnd));
  api.on(SUBAGENT_SPAWNED, safe(driver.onSubagentSpawned));
  // This gate MUST return its decision. The observation-only wrapper above
  // deliberately fire-and-forgets, which would discard a block result and
  // let a revoked rollout reach the model anyway.
  api.on(BEFORE_AGENT_RUN, async (event, ctx) => {
    try {
      return await driver.onBeforeAgentRun(event, ctx);
    } catch (err) {
      logger?.warn?.(
        `[${pluginId}] rollout run gate failed: ${err?.message ?? err}`,
      );
      return undefined;
    }
  });
  // Like the run gate, this policy hook must return synchronously/through its
  // promise. It is registered only in training mode and becomes active only
  // after the control plane has revoked this exact rollout lease.
  api.on(BEFORE_TOOL_CALL, (event, ctx) => {
    try {
      return driver.onBeforeToolCall(event, ctx);
    } catch (err) {
      logger?.warn?.(
        `[${pluginId}] rollout tool fence failed: ${err?.message ?? err}`,
      );
      return {
        block: true,
        blockReason: "PerceptEye could not verify the active rollout lease",
      };
    }
  });

  // ── RUNNING THE ROLLOUTS THIS LANE CLAIMS ─────────────────────────────
  //
  // Not behind its own switch. `PERCEPTEYE_AGENT_MODE` already answers "does
  // this install drive?" -- training means it claims rollouts and runs them,
  // production means it does not -- and a second flag was a second answer to
  // that same question. The state it would have named, "claim rollouts but
  // wait for a human to start each turn", is a distinction with no customer
  // behind it: an operator who wants the agent left alone sets production.
  //
  // Reached only from training mode, because that is the only mode in which
  // this function is called at all. Note what is NOT done here: the hooks
  // above stay subscribed regardless, so if the cron seam is unavailable the
  // plugin keeps claiming and delivering through injection rather than losing
  // rollouts entirely. Starting turns is an ADDITION to that lane, not a
  // replacement for it -- which is what makes the degradation path safe.
  //
  // The other half of that path lives in the runner: on a degraded start it
  // STOPS POLLING, so the injection lane is left as the only claimer instead
  // of competing with a loop that claims and hands back every 30 seconds.
  // `capture` below is what can re-arm it, and only because both hooks it is
  // bound to mean the host has just handed over a cron context.
  let unattended = null;
  {
    // `getCron` lives on the gateway hook CONTEXT and nowhere else, so it has
    // to be captured when the hook fires and resolved lazily afterwards -- the
    // service may not be up at `gateway_start`, which is why this stores the
    // context rather than the service. `cron_changed` carries the same
    // context and is captured too, so a cron that arrives later is still
    // reachable.
    let gatewayCtx = null;
    unattended = createUnattendedRunner({
      // No transport of its own: it claims through `driver.claim`, which is
      // both the registration gate and the outbox drain. See `claim` above.
      driver,
      startTurn: startTurn ?? cronTurnStarter(() => gatewayCtx?.getCron?.()),
      logger,
    });
    const capture = (ctx) => {
      if (ctx?.getCron) gatewayCtx = ctx;
    };
    api.on(GATEWAY_START, safe((_event, ctx) => {
      capture(ctx);
      unattended.start();
    }));
    // A cron change re-arms the poller, but never after gateway_stop.
    api.on("cron_changed", safe((_event, ctx) => {
      capture(ctx);
      unattended.resume();
    }));
    // The gateway is going down: no more claims, and no lease renewal or
    // deadline timer left running behind it.
    api.on(GATEWAY_STOP, safe(() => {
      unattended.stop();
      driver.stopTimers();
    }));
    logger?.info?.(
      `[${pluginId}] training mode: this plugin claims rollouts and runs them, ` +
      `starting its own turns in dedicated 'percepteye-rollout-*' sessions, ` +
      `one at a time. Set PERCEPTEYE_AGENT_MODE=production to stop.`,
    );
  }

  driver.unattended = unattended;
  // Exposed for diagnostics and focused tests; invoking it performs the same
  // single cached registration the first claim would perform.
  driver.ensureRegistered = ensureRegistered;
  // The rules' declaration, and why it registered nothing (null when it did,
  // or when no rules are configured) once `rulebook` settles. The Python
  // SDK's `rulebook_refusal`; the production lane's is on `capture`.
  driver.rulebook = rulebook;
  Object.defineProperty(driver, "rulebookRefusal", {
    get: () => rulebookRefusal, enumerable: true,
  });
  return driver;
}

// Re-exported for the tests that pin these behaviours against this lane.
export { conversationAccessGranted, lastAssistantText };
