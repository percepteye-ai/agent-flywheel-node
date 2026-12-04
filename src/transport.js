/**
 * Every control-plane call this package makes, and how each one is made safe
 * to resend.
 *
 * NO COUNT IN THAT SENTENCE, deliberately. It used to open "the nine
 * control-plane calls" and went stale the moment `captureCurrent` was added --
 * a reviewer counting the header against the served-route list would have been
 * counting nine of ten. What keeps this file's surface honest is not a number
 * in a comment but `test/config-gate.test.js`, which parses every
 * `request("METHOD", "<path>")` out of THIS SOURCE and asserts the control
 * plane serves it. A count restates that check without performing it.
 *
 * A port of `agent_flywheel/transport.py`. Everything here is
 * OUTBOUND-ONLY: there is no listening socket anywhere in this package, and a
 * customer's agent opens every connection.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";

import { pythonJson } from "./declaration.js";
import { MAX_BACKOFF_MS } from "./http.js";
import { TransportError } from "./errors.js";
import { isLowerSha256 } from "./execution-identity.js";
import {
  ContractError, PRODUCTION_OUTCOME_BATCH_MAX_ITEMS,
  PRODUCTION_TURN_BATCH_MAX_ITEMS, TURN_FEEDBACK_BATCH_MAX_ITEMS,
  productionAgentIdentifier,
  productionIdentifier, productionOutcome, productionTaskIdentifier,
  productionTurnIdentifier,
  rolloutOutputToWire, turnFeedback,
  rolloutRequestFromWire, rulebookReceiptFromWire, rulebookRequestToWire,
} from "./wire.js";

/** The share of this process's descriptor limit past which every beat warns. */
export const DESCRIPTORS_HIGH_SHARE = 0.8;

/**
 * This serving process's open descriptors, its descriptor limit and its thread
 * count, as each beat reports them (`process` on `POST
 * /rollouts/{id}/heartbeat`): the warning that comes before EMFILE.
 * tau3-po-agent, 2026-12-04, reached 1,013 of 1,024 open descriptors in 35 h,
 * then 96 episodes died with "Too many open files" and nothing had said it
 * was coming. A gauge this platform cannot read is left out. Same keys as the
 * Python SDK's `process_gauges`.
 */
export function processGauges() {
  const out = {};
  for (const dir of ["/proc/self/fd", "/dev/fd"]) {
    try { out.open_fds = Math.max(0, readdirSync(dir).length - 1); break; } catch { /* next */ }
  }
  try {
    const limits = readFileSync("/proc/self/limits", "utf8");
    const soft = /^Max open files\s+(\d+)/m.exec(limits);
    if (soft) out.fd_limit = Number(soft[1]);
  } catch { /* not Linux */ }
  try {
    const threads = /^Threads:\s+(\d+)/m.exec(readFileSync("/proc/self/status", "utf8"));
    if (threads) out.threads = Number(threads[1]);
  } catch { /* not Linux */ }
  return out;
}

function warnIfDescriptorsHigh(g) {
  if (g.open_fds !== undefined && g.fd_limit
      && g.open_fds >= DESCRIPTORS_HIGH_SHARE * g.fd_limit) {
    console.warn(`agent-flywheel: this process holds ${g.open_fds} open descriptors `
      + `of its limit of ${g.fd_limit}; at the limit every new episode fails `
      + "with 'Too many open files'");
  }
}

/**
 * `json.dumps(value, sort_keys=True)`, in JavaScript -- for STRINGS, BOOLEANS,
 * NULLS AND INTEGERS. Numbers that are not integers are the one gap, and it is
 * named below rather than left to be found by a digest that does not match.
 *
 * THE IDEMPOTENCY KEY IS A CROSS-SDK CONTRACT, and this function is the whole
 * of it. Both packages hash a batch of turns -- and a rulebook declaration,
 * through the same `bodyDigest` -- and send the digest as that body's
 * `Idempotency-Key`; a customer who migrates harnesses with turns still on
 * disk gets each SDK defeating the other's de-duplication if the two hash the
 * same payload differently.
 *
 * `JSON.stringify` differs from Python's default in three ways that ARE
 * handled here, and this shipped claiming a parity it did not have until a
 * test in the Python package (`test_report_turns_wire.py`) hashed one real
 * batch through both ends and compared the digests:
 *
 *   1. KEY ORDER  -- Python sorts; JS preserves insertion order.
 *   2. SEPARATORS -- Python's defaults are ", " and ": ", WITH the spaces.
 *   3. NON-ASCII  -- Python's `ensure_ascii=True` escapes every non-ASCII
 *      codepoint; JS emits it literally. This is the one that bites in
 *      practice, because what is being hashed is end users' own messages.
 *
 * NUMBERS ARE A FOURTH WAY, AND THIS SIDE ALONE CANNOT CLOSE IT. Python
 * renders a float with `repr`, JS with `Number.prototype.toString`, and they
 * disagree on more than spacing (each verified by running both):
 *
 *     12.0  ->  Python `12.0`   Node `12`
 *     1e-7  ->  Python `1e-07`  Node `1e-7`
 *     1e16  ->  Python `1e+16`  Node `10000000000000000`
 *    -0.0   ->  Python `-0.0`   Node `0`
 *
 * The first row is the one that matters and is also the reason a JS-side
 * float formatter would be a pretence rather than a fix:
 * `JSON.parse('{"latency_ms": 12.0}')` yields the number 12 with int-vs-float
 * ALREADY ERASED, so nothing here can know which of the two forms Python would
 * have emitted for the same file. This is reachable, not theoretical -- a tool
 * call's `arguments` and `latency_ms` are the customer's own JSON, read back
 * off disk.
 *
 * Closing it needs ONE canonicaliser applied on BOTH sides before hashing, so
 * it is a change to the Python package too; a second number formatter here
 * would fix the two rare rows and leave the common one broken while looking
 * settled. Until then the guarantee is exactly: a batch of strings, booleans,
 * nulls and integers hashes identically on both sides, and a batch carrying a
 * non-integral or very large number may not -- in which case the replay is
 * caught by the server's per-turn (org, agent, turn_id) rule, which this key
 * sits in front of rather than replaces. `test/transport.test.js` pins the gap
 * so it stays visible instead of being certified away by an integers-only
 * fixture.
 */
function stableStringify(value) {
  return pythonJson(value, { sortKeys: true });
}

/**
 * The digest an idempotency key carries for a request body: a sha256 over
 * `stableStringify`, first 32 hex characters. ONE DERIVATION for every keyed
 * body -- the turn batch and the rulebook -- as the Python SDK's
 * `_body_digest` is one, so the same body gets the same key from either
 * package.
 */
function bodyDigest(value) {
  return createHash("sha256")
    .update(stableStringify(value))
    .digest("hex")
    .slice(0, 32);
}

const clampInt = (v, lo, hi) => Math.max(lo, Math.min(hi, Number(v) || lo));

/**
 * `urllib.parse.quote(value, safe="-._~")`, for cross-SDK keys.
 *
 * TWO CONSUMERS, which is why it is exported. `outbox.js` turns the same
 * opaque rollout id into a FILENAME, and an id that percent-encodes one way
 * for the URL and is filtered another way for the file would let two ids that
 * differ only in stripped characters share one spool path -- losing the second
 * result exactly as the outbox exists to prevent.
 */
export function quoteIdentifier(value) {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** Longest identifier `urlSegment` puts in a path. */
export const MAX_URL_SEGMENT_CHARS = 256;
const SEGMENT_CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * ONE caller-supplied identifier as ONE URL path segment, or a
 * `ContractError` naming why it cannot be one. THE ONE RULE for every
 * identifier this package interpolates into a path -- a rollout id, an agent
 * id, a run id -- and the Python SDK's rule, refusal for refusal: empty, `.`,
 * `..`, a `/` or `\`, a control character, more than
 * `MAX_URL_SEGMENT_CHARS` characters, or text that is not well-formed
 * Unicode is refused; anything else is percent-encoded by `quoteIdentifier`.
 *
 * Refused rather than encoded, because encoding is not enough: `%2F` and
 * `%2E%2E` are decoded back to a separator or a dot segment by the proxies
 * and routers in front of the control plane, and a path that resolves
 * somewhere else is a request to a different resource.
 */
export function urlSegment(value, what = "identifier") {
  if (typeof value !== "string" || !value) {
    throw new ContractError(`${what} must be a non-empty string`);
  }
  if (value === "." || value === "..") {
    throw new ContractError(`${what} must not be "." or ".."`);
  }
  if (value.includes("/") || value.includes("\\")) {
    throw new ContractError(`${what} must not contain "/" or "\\"`);
  }
  if (SEGMENT_CONTROL.test(value)) {
    throw new ContractError(`${what} must not contain a control character`);
  }
  // Counted in CODE POINTS, as Python's len() counts them: an astral
  // character is two UTF-16 units, so `.length` refused an id of 129 emoji
  // that the Python SDK's `_path_segment` takes.
  if (value.length > MAX_URL_SEGMENT_CHARS
      && [...value].length > MAX_URL_SEGMENT_CHARS) {
    throw new ContractError(
      `${what} must be at most ${MAX_URL_SEGMENT_CHARS} characters`,
    );
  }
  try {
    return quoteIdentifier(value);
  } catch {
    throw new ContractError(`${what} contains invalid Unicode`);
  }
}

/** One opaque, control-plane-authored rollout id as a safe URL segment. */
function rolloutPath(rollout, suffix) {
  return `/rollouts/${urlSegment(rollout?.rolloutId, "rollout_id")}/${suffix}`;
}

/**
 * Why a rulebook declaration came back with no receipt, as one sentence.
 *
 * ONE builder, for the transport's own failures and for a caller holding a
 * transport that threw instead: both lanes report what happened to the rules
 * the same way. The error's message is kept whole because it carries the
 * cause -- `http.js` puts the control plane's refusal (`rulebook_invalid`
 * with the rule's cause and index, `rulebook_unattributed` with the binding
 * status) or the transport failure after the status.
 *
 * "NOT REGISTERED" ONLY WHEN IT IS KNOWN. A failure after the request may
 * have landed -- a timeout, a dropped connection, a 502 from a proxy whose
 * upstream finished -- is `TransportError.ambiguous`, and the rules may be in
 * force: saying the rulebook is unchanged would send an operator to believe
 * the old one still is. That failure is named as unknown, with the one remedy
 * that is safe either way. The Python SDK's `rulebook_refusal`, word for word.
 */
export function rulebookRefusal(err) {
  if (err instanceof TransportError && err.ambiguous) {
    return (
      "whether this agent's rules were registered is unknown: " +
      `${err.message}. The control plane may have received them before the ` +
      "failure; declaring the same rules again is safe, because rules equal " +
      "to the ones in force are answered unchanged."
    );
  }
  return (
    `this agent's rules were not registered: ${err?.message ?? err}. The ` +
    "rulebook in force, if any, is unchanged."
  );
}

/**
 * Why the configured `rules` were never SENT, as one sentence, for an install
 * that cannot reach `declareRulebook` at all -- or `null` when no rules are
 * configured, since then nothing was owed.
 *
 * The declaration needs a key and a control-plane client, and nothing else:
 * so `cause` names which of those is missing (no API key, in either lane; a
 * client that would not build, in production), or that the operator switched
 * the whole plugin off (`capture` disabled, where `index.js` registers
 * nothing). ONE sentence for every such path, as `declareRulebook` is one
 * step. A value that is no list of strings is named INSTEAD, by the same
 * reader `registerRulebook` refuses it with: it would be refused once the
 * cause is fixed too, and the Python SDK refuses it at startup before asking
 * about credentials at all.
 */
export function rulesNeverSent(rules, cause) {
  if (rules === null || rules === undefined) return null;
  try {
    rulebookRequestToWire(rules);
  } catch (err) {
    return rulebookRefusal(err);
  }
  return `${cause}, so the configured rules were never sent to the control plane.`;
}

/** A refusal sentence as the start of a sentence in a longer log line. */
export function sentence(text) {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * Declare the operator's `rules` once, after this agent's registration, and
 * say what happened. Resolves to the refusal sentence, or `null` when the
 * control plane registered them (or answered that they are already in force).
 *
 * THE ONE STEP BOTH LANES TAKE -- `registerTurnCapture` in production (after
 * the verdict read), `registerRolloutDriver` in training (after the
 * registration, or at once when the install does not drive: the route needs
 * a key, not a worker) -- so the two cannot send, log or record a declaration
 * differently. Neither lane puts it on a chain another call waits on.
 *
 * `null` RULES SEND NOTHING, which is not `[]`: an install that configures no
 * rules must not retract the rulebook another surface registered.
 *
 * NEVER REJECTS, and never throws into its caller, whatever the transport
 * does: a refused or undeliverable declaration costs the rules, never the
 * registration, the verdict read, the policy read or local capture.
 */
export async function declareRulebook({
  transport, rules, pluginId, logger = null,
}) {
  if (rules === null || rules === undefined) return null;
  let outcome;
  try {
    outcome = await transport.registerRulebook(rules);
  } catch (err) {
    outcome = { receipt: null, refusal: rulebookRefusal(err) };
  }
  if (outcome?.refusal) {
    logger?.warn?.(`[${pluginId}] ${outcome.refusal}`);
    return outcome.refusal;
  }
  const receipt = outcome?.receipt ?? {};
  logger?.info?.(
    `[${pluginId}] declared this agent's workflow rules for its Product: ` +
    `${receipt.status ?? "accepted"}` +
    (receipt.version != null
      ? ` (version ${receipt.version}, ${receipt.rule_count} rule(s))`
      : "") + ".",
  );
  return null;
}

/**
 * Statuses on `GET /agents/{id}/capture` that are the control plane's answer,
 * not a blip: a key it does not accept (401), a key or agent it will not
 * answer for (403), no such agent or no such route (404 -- a control plane
 * older than the read). The Python SDK's `CAPTURE_READ_REFUSALS`.
 */
export const CAPTURE_READ_REFUSALS = new Set([401, 403, 404]);

/**
 * The verdict-read body for an answer that grants nothing: an answered
 * refusal (`capture.turns` false) whose reason names what the control plane
 * said, so `captureVerdict` reads it as an answer. The Python SDK's
 * `capture_read_refusal`, word for word.
 */
export function captureReadRefusal(what) {
  return { capture: { turns: false, reason:
    "the control plane did not grant this agent production capture when " +
    `asked (${what}), so nothing is uploaded. Turns are still captured ` +
    "locally." } };
}

/** Bounded, header-safe idempotency identity for an opaque rollout id. */
function rolloutOperationKey(operation, rollout) {
  const rolloutId = rollout?.rolloutId;
  if (typeof rolloutId !== "string" || !rolloutId) {
    throw new ContractError("rollout_id must be a non-empty string");
  }
  const digest = createHash("sha256").update(rolloutId, "utf8").digest("hex");
  return `${operation}-${digest}`;
}

export class AttachTransport {
  /**
   * @param {import("./http.js").ControlPlaneClient} client
   * @param {{agentId: string, waitMs?: number, leaseMs?: number}} opts
   */
  constructor(client, { agentId, waitMs = 5000, leaseMs = 1_800_000 } = {}) {
    if (!agentId) throw new Error("agentId is required");
    this._c = client;
    this.agentId = agentId;
    this.waitMs = clampInt(waitMs, 0, 25_000);
    this.leaseMs = clampInt(leaseMs, 1_000, 1_800_000);
    // Activated only after an authenticated registration succeeds. A failed
    // or legacy registration cannot make this worker claim an exact identity.
    this.agentExecutionSha256 = null;
  }

  health() {
    return this._c.request("GET", "/health");
  }

  /**
   * Create or update this agent's row. THE ONLY PRODUCER of one -- no other
   * route in the control plane creates a `FlywheelAgent`, so an agent that
   * never registers cannot be consented to, graded or described. Replayable:
   * the route is an upsert and the key collapses a network-level resend.
   *
   * The payload is built by its caller, `capture.js:enrol`, which is where
   * the three-state `discovered_agent` decision is made and explained.
   */
  async register(spec) {
    const response = await this._c.request("POST", "/agents", {
      jsonBody: spec,
      idempotencyKey: `reg-${quoteIdentifier(this.agentId)}`,
    });
    const executionSha = spec?.agent_execution_sha256;
    this.agentExecutionSha256 = isLowerSha256(executionSha)
      ? executionSha
      : null;
    return response;
  }

  /**
   * Declare the workflow rules this agent follows as its Product's rulebook
   * (`$defs.RulebookRequest`). `[]` retracts the rulebook in force. Resolves
   * to `{receipt, refusal}`, exactly one of them non-null.
   *
   * THE PRODUCT IS NOT SENT. The control plane writes to the one Product whose
   * Flywheel spec declares this agent; an agent declared by none, or by more
   * than one, is refused (409 `rulebook_unattributed`) and nothing is written.
   *
   * ITS OWN ROUTE, not the registration body and not `describe`: the
   * registration is persisted whole on every restart, and a declaration
   * withholds this agent's execution identity. Rules have neither cost here.
   *
   * FAILS OPEN, like `policyCurrent`: rules the control plane refuses, or a
   * control plane that cannot answer, must not stop the agent, its capture or
   * its policy read -- the rulebook in force is simply unchanged. Nothing the
   * control plane does or fails to do rejects from here; `refusal` is the
   * sentence saying why there is no receipt, carrying the control plane's own
   * cause (the rule it refused and its index, or the binding that attributes
   * the agent to no single Product) rather than one message for every cause.
   * Only `rules` that are not a list of strings reject, with a
   * `ContractError`, before anything is sent: that is a caller's mistake, not
   * the control plane's answer. The Python SDK's
   * `AttachTransport.register_rulebook`, refusal for refusal.
   *
   * REPLAYABLE. The same rules answer `unchanged` and register nothing, so an
   * ambiguous retry is harmless and the client's retries stay ON. The key is
   * `bodyDigest` over the body, so both SDKs send one key for one
   * declaration, non-ASCII rules included (strings are the one wire type, so
   * the float gap `stableStringify` names cannot reach it).
   */
  async registerRulebook(rules) {
    const jsonBody = rulebookRequestToWire(rules);
    let agent;
    try {
      agent = urlSegment(this.agentId, "agent_id");
    } catch (err) {
      return { receipt: null, refusal: rulebookRefusal(err) };
    }
    let reply;
    try {
      reply = await this._c.request("POST", `/agents/${agent}/rulebook`, {
        jsonBody,
        idempotencyKey: `rulebook-${agent}-${bodyDigest(jsonBody)}`,
      });
    } catch (err) {
      return { receipt: null, refusal: rulebookRefusal(err) };
    }
    try {
      return { receipt: rulebookReceiptFromWire(reply), refusal: null };
    } catch (err) {
      // The control plane ANSWERED 2xx, so "not registered" would be a guess.
      // A receipt outside the published contract is named as what it is.
      return {
        receipt: null,
        refusal:
          "the control plane answered this agent's rules with a receipt " +
          `this SDK cannot read (${err.message}), so whether they are in ` +
          "force is unknown.",
      };
    }
  }

  /**
   * What policy this agent should be running, per the control plane.
   *
   * FAILS OPEN, deliberately. A control plane that cannot answer must not stop
   * an agent from running, so an empty answer means "keep doing what you were
   * doing" -- exactly the behaviour before this endpoint existed.
   *
   * ⚠ `policy.prompt` IS NOT PROMPT TEXT. It is the control plane's own
   * prompt-PIN identity snapshot (`{pins, digest, captured_at}`), unrelated to
   * the customer's optimized prompt; the text comes from `promptCurrent`
   * below. CONSUMER: `policy.js`, which reads `endpoint` (`base_url`,
   * `model`, and `api_key_env`, which with `base_url` decides whether this
   * plugin's own key is supplied for it), `withdrawn` and `reason`, and for
   * the startup line `arm`, `candidate_available` and `serving_generation`,
   * and reports what it cannot apply.
   */
  async policyCurrent() {
    try {
      return (await this._c.request("GET", "/policy/current")) || {};
    } catch {
      return {};
    }
  }

  /**
   * The approved optimized system prompt, or `{}`.
   *
   * Same fail-open contract, and for a sharper reason: a control plane that
   * cannot answer must never BLANK a running agent's instructions. `{}` means
   * KEEP THE PROMPT YOU HAVE; it never means "use no prompt".
   *
   * CONSUMER: `policy.js:createPolicySource.resolve`, which decides whether
   * the answer may be applied and returns it to the host from
   * `before_prompt_build`. Both this method and `policyCurrent` above shipped
   * with NO consumer at all -- two reads whose answers were thrown away, which
   * is the same defect as a route nobody serves, pointed the other way.
   */
  async promptCurrent() {
    try {
      return (await this._c.request("GET", "/prompt/current")) || {};
    } catch {
      return {};
    }
  }

  /**
   * Claim up to `maxRollouts` rollouts. Returns `{rollouts, pollAfterMs}`.
   *
   * REPLAYABLE THROUGH ITS KEY. A resent claim that MAY already have been
   * processed would lease a SECOND batch while the first is held by nobody --
   * those rollouts would then sit untouched until their leases lapse. What
   * prevents it is the Idempotency-Key: ONE fresh key per call, sent unchanged
   * on every retry of that call, and the control plane answers a replay of a
   * key with the batch it already leased under it (re-issuing each rollout's
   * inference key) instead of leasing more. So an ambiguous failure -- a
   * timeout, a connection reset -- is retried like any other.
   *
   * `pollAfterMs` is the server's own backoff: 0 is an answer ("poll again
   * now") and is kept, a negative one is read as 0, and only an absent or
   * non-numeric one falls back to 1000.
   */
  async claim(maxRollouts) {
    const jsonBody = {
      agent_id: this.agentId,
      max: clampInt(maxRollouts, 1, 16),
      wait_ms: this.waitMs,
      lease_ms: this.leaseMs,
    };
    if (this.agentExecutionSha256 !== null) {
      jsonBody.agent_execution_sha256 = this.agentExecutionSha256;
    }
    let body;
    try {
      body = await this._c.request("POST", "/rollouts/claim", {
        jsonBody,
        idempotencyKey: crypto.randomUUID(),
        timeoutMs: this.waitMs + 10_000,
        retryRateLimited: false,
      });
    } catch (err) {
      if (!(err instanceof TransportError) || err.statusCode !== 429) throw err;
      // BACKPRESSURE, not a failure: the control plane holds this agent's
      // width at what the serving model's live load allows (Mission Control
      // `serving_backpressure`) or at its claim rate. No work now; come back
      // after the server's jittered backoff. Never retried in place and
      // never a refusal that brakes claiming. Python's `claim_backoff_ms`.
      return { rollouts: [], pollAfterMs: claimBackoffMs(err) };
    }
    const raw = body.rollouts || [];
    const pollAfter = typeof body.poll_after_ms === "number"
      && Number.isFinite(body.poll_after_ms)
      ? Math.max(0, Math.trunc(body.poll_after_ms))
      : 1000;
    return {
      rollouts: raw.map(rolloutRequestFromWire),
      pollAfterMs: pollAfter,
    };
  }

  /**
   * May this key upload this agent's production turns, right now?
   *
   * A READ, and that is the point. The verdict used to be reachable only
   * through `POST /agents` -- an upsert -- so re-asking cost a write, and a
   * registration that omits `discovered_agent` is recorded as introspection
   * `disabled`, which stops that agent's description driving workflow
   * generation.
   *
   * `register` above is still called, ONCE, at startup: it is the only
   * producer of the agent row this verdict is computed from, and without it
   * the answer is permanently "not registered". Re-asking is what this route
   * made free, not registering. See `capture.js:enrol`.
   *
   * FAILS CLOSED. An unreachable control plane resolves to `{}`, which the
   * caller reads as "no". The opposite of `policyCurrent`, which fails OPEN
   * because keeping the current policy is the safe answer there -- the two
   * look alike and their safe directions are opposite, which is why this one
   * says so.
   *
   * A DEFINITIVE ANSWER IS AN ANSWER, though. A 401, 403 or 404 on this read,
   * or a 2xx body with no `capture` block in it, is the control plane
   * deciding, not a blip: it will say the same thing to the next read.
   * Resolved as `{}` it read as "consent unknown", so an outcome reported
   * meanwhile was kept on disk for good and every report re-asked. Each
   * resolves to an answered refusal naming what was said
   * (`captureReadRefusal`); only a failure with no answer, or a status outside
   * `CAPTURE_READ_REFUSALS`, is `{}`. The Python SDK's `capture_current`.
   */
  async captureCurrent(agentId) {
    if (productionAgentIdentifier(agentId) === null) return {};
    let agent;
    try {
      agent = urlSegment(agentId, "agent_id");
    } catch {
      return {};
    }
    let body;
    try {
      body = await this._c.request("GET", `/agents/${agent}/capture`);
    } catch (err) {
      if (err instanceof TransportError
          && CAPTURE_READ_REFUSALS.has(err.statusCode)) {
        return captureReadRefusal(String(err.message));
      }
      return {};
    }
    const cap = body?.capture;
    if (cap && typeof cap === "object" && !Array.isArray(cap)) return body;
    return captureReadRefusal("it answered with no capture verdict in the body");
  }

  /**
   * Upload a batch of captured PRODUCTION turns.
   *
   * REPLAYABLE. The server keys each turn on (org, agent, turn_id) and
   * answers an identical resubmission as a duplicate, so an ambiguous retry
   * costs nothing. This therefore leaves the client's default retry
   * behaviour ON.
   *
   * The idempotency key covers the BATCH, matching
   * `agent_flywheel.transport.report_turns`, so a network-level
   * replay of the same bytes is collapsed before the per-turn rule is reached.
   * Both ends derive it the same way -- a sha256 over the turns, first 32 hex
   * characters -- because two SDKs deriving one key differently would defeat
   * the collapse for whichever customer happened to switch harnesses.
   */
  reportTurns(agentId, turns) {
    if (productionAgentIdentifier(agentId) === null) {
      throw new ContractError(
        "production turn agent_id does not match the published production agent identifier grammar",
      );
    }
    if (
      !Array.isArray(turns)
      || turns.length < 1
      || turns.length > PRODUCTION_TURN_BATCH_MAX_ITEMS
    ) {
      throw new ContractError(
        `production turn batches must contain between 1 and ${PRODUCTION_TURN_BATCH_MAX_ITEMS} turns`,
      );
    }
    turns.forEach((turn, index) => {
      if (!turn || typeof turn !== "object" || Array.isArray(turn)) {
        throw new ContractError(`production turn ${index} must be an object`);
      }
      if (productionTurnIdentifier(turn.turn_id) === null) {
        throw new ContractError(`production turn ${index} has an invalid turn_id`);
      }
      if (
        Object.hasOwn(turn, "conversation_id")
        && productionIdentifier(turn.conversation_id) === null
      ) {
        throw new ContractError(
          `production turn ${index} has an invalid conversation_id`,
        );
      }
      if (
        Object.hasOwn(turn, "task_id")
        && productionTaskIdentifier(turn.task_id) === null
      ) {
        throw new ContractError(`production turn ${index} has an invalid task_id`);
      }
    });
    return this._c.request("POST", "/turns", {
      jsonBody: { agent_id: agentId, turns },
      idempotencyKey: `turns-${quoteIdentifier(agentId)}-${bodyDigest(turns)}`,
    });
  }

  /**
   * Upload a batch of reported outcomes: `POST /outcomes`.
   *
   * How production turns or conversations actually turned out, each in the
   * shape `productionOutcome` validates -- which every outcome is passed
   * through again here, so a batch that leaves is one the published schema
   * accepts. REPLAYABLE, like `reportTurns`: the control plane keys each
   * outcome on its `outcome_id` and answers a replay as a duplicate. The
   * idempotency key is the turn batch's derivation over the outcomes,
   * matching `agent_flywheel.transport.report_outcomes`.
   */
  reportOutcomes(agentId, outcomes) {
    if (productionAgentIdentifier(agentId) === null) {
      throw new ContractError(
        "production outcome agent_id does not match the published production agent identifier grammar",
      );
    }
    if (
      !Array.isArray(outcomes)
      || outcomes.length < 1
      || outcomes.length > PRODUCTION_OUTCOME_BATCH_MAX_ITEMS
    ) {
      throw new ContractError(
        `production outcome batches must contain between 1 and ${PRODUCTION_OUTCOME_BATCH_MAX_ITEMS} outcomes`,
      );
    }
    const body = outcomes.map(productionOutcome);
    return this._c.request("POST", "/outcomes", {
      jsonBody: { agent_id: agentId, outcomes: body },
      idempotencyKey: `outcomes-${quoteIdentifier(agentId)}-${bodyDigest(body)}`,
    });
  }

  /**
   * Upload a batch of per-turn feedback: `POST /turn-feedback`.
   *
   * What the user did with one turn of one episode, each in the shape
   * `turnFeedback` validates -- which every report is passed through again
   * here. REPLAYABLE, like `reportOutcomes`: the control plane keys each
   * report on its `feedback_id` and answers a replay as a duplicate. The
   * idempotency key is the outcome batch's derivation over the feedback,
   * matching `agent_flywheel.transport.report_turn_feedback`.
   */
  reportTurnFeedback(agentId, feedback) {
    if (productionAgentIdentifier(agentId) === null) {
      throw new ContractError(
        "turn feedback agent_id does not match the published production agent identifier grammar",
      );
    }
    if (
      !Array.isArray(feedback)
      || feedback.length < 1
      || feedback.length > TURN_FEEDBACK_BATCH_MAX_ITEMS
    ) {
      throw new ContractError(
        `turn feedback batches must contain between 1 and ${TURN_FEEDBACK_BATCH_MAX_ITEMS} reports`,
      );
    }
    const body = feedback.map(turnFeedback);
    return this._c.request("POST", "/turn-feedback", {
      jsonBody: { agent_id: agentId, feedback: body },
      idempotencyKey: `turn-feedback-${quoteIdentifier(agentId)}-${bodyDigest(body)}`,
    });
  }

  /**
   * Renew the lease on a rollout that is STILL RUNNING.
   *
   * A REQUIREMENT ON WHOEVER HOLDS THE ROLLOUT, not an optional ping. The
   * control plane reaps a lease that stops being renewed and requeues the work
   * while attempts remain, so a rollout that outlives `leaseMs` -- 30 minutes by
   * default, routine for a multi-tool task -- is handed to somebody else while
   * this process is still working on it. The result then lands against a lease
   * this process no longer owns: `report` is answered for an attempt that was
   * superseded, and `heartbeat` itself raises `LeaseLost` (HTTP 410), which is
   * the signal to stop working and report nothing rather than to retry.
   *
   * So a caller that keeps a rollout across an await must beat it at roughly
   * `leaseMs / 3` until it reports or gives it back. The Python end does this
   * from `RolloutRunner`, pinned by
   * `tests/test_lease_and_concurrency.py::test_a_long_rollout_heartbeats_its_lease`.
   */
  heartbeat(rollout, { progress } = {}) {
    const payload = {
      lease_token: rollout.leaseToken,
      extend_ms: Math.min(this.leaseMs, 600_000),
    };
    if (progress) payload.progress = progress;
    payload.process = processGauges();
    warnIfDescriptorsHigh(payload.process);
    return this._c.request(
      "POST", rolloutPath(rollout, "heartbeat"), { jsonBody: payload },
    );
  }

  /**
   * Report the result. REPLAYABLE: the server keys on (rollout_id, attempt),
   * so an identical replay is acknowledged as a duplicate rather than
   * double-counted -- which is why this one keeps ambiguous retries ON.
   */
  report(rollout, output) {
    return this._c.request("POST", rolloutPath(rollout, "result"), {
      jsonBody: rolloutOutputToWire(output),
      idempotencyKey: rolloutOperationKey("result", rollout),
      headers: rollout.leaseToken
        ? { "X-Percepteye-Lease-Token": rollout.leaseToken }
        : null,
    });
  }

  /**
   * Give the work back, TYPED.
   *
   * This is not a low reward. It is "do not train on this" -- a substrate
   * fault, an expired credential, a crash. Reporting a crashed rollout as a
   * zero-scoring one teaches the policy that its own behaviour caused an
   * outcome it had nothing to do with.
   */
  abandon(rollout, { reason, detail = "" }) {
    if (!reason) throw new Error("abandon requires a typed reason");
    return this._c.request("POST", rolloutPath(rollout, "abandon"), {
      jsonBody: { lease_token: rollout.leaseToken, reason, detail },
      idempotencyKey: rolloutOperationKey("abandon", rollout),
    });
  }

}

/** A claim answered 429 with no usable backoff waits this long: an empty
 * claim's own `pollAfterMs` fallback. */
const CLAIM_BACKOFF_FALLBACK_MS = 1000;

/**
 * How long a claim answered 429 waits: the body's `detail.poll_after_ms`
 * (the server's jittered window, exact to the millisecond), else its
 * `Retry-After`, each capped as every backoff is (`MAX_BACKOFF_MS`).
 * Python's `claim_backoff_ms`.
 */
export function claimBackoffMs(err) {
  const hint = err?.body?.detail?.poll_after_ms;
  if (typeof hint === "number" && Number.isFinite(hint) && hint > 0) {
    return Math.trunc(Math.min(hint, MAX_BACKOFF_MS));
  }
  if (typeof err?.retryAfterMs === "number") return Math.trunc(err.retryAfterMs);
  return CLAIM_BACKOFF_FALLBACK_MS;
}
