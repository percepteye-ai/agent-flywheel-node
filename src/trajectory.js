/**
 * The trajectory writer: append-only JSONL, one line per executed tool call.
 *
 * This file is the wire format, not an implementation detail. The Python SDK
 * reads exactly `$PERCEPTEYE_TRAJECTORY_DIR/tool_calls.jsonl`, so this module
 * and `agent_flywheel.outcomes` are two ends of one ABI. Anything
 * that can append a line can feed the flywheel -- that is why the format is a
 * file and not a function call.
 *
 * Two rules the Python end depends on:
 *   - append-only and flushed per call, so a killed run keeps every call up to
 *     the kill rather than losing all of them;
 *   - one JSON object per line, because the reader recovers per line. A
 *     truncated final write costs that record and nothing else.
 *
 * Zero dependencies, `node:fs` only. This runs inside someone else's agent.
 */
import { appendFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

import {
  checksToWire, parseJsonWithConstants, reportedOutcome, toolCallToWire,
} from "./wire.js";

export const TRAJECTORY_DIR_ENV = "PERCEPTEYE_TRAJECTORY_DIR";
export const TOOL_CALLS_FILENAME = "tool_calls.jsonl";
/** Where an agent's own environment states its grade: `runner.py OUTCOME_FILENAME`. */
export const OUTCOME_FILENAME = "outcome.json";
/**
 * The checks a rollout's agent recorded AS THEY LANDED (`recordCheck`), one
 * JSON row per line beside its tool calls: `outcomes.py CHECKS_FILENAME`. A
 * file, so a rollout cut off at its deadline still reports what it had run.
 */
export const CHECKS_FILENAME = "checks.jsonl";

/** Keys the contract accepts, in the order `to_wire()` emits them. */
const OPTIONAL_KEYS = [
  "output", "error", "error_class", "latency_ms", "agent_name", "tool_call_id",
  // The call's own effect (true: it changed nothing). `false` is a stated
  // answer and is emitted; only an unstated one is left out.
  "read_only",
];

/**
 * A tool call's arguments as the contract's OBJECT, the way the Python SDK's
 * `record_tool_call` builds them (`dict(arguments or {})`): an object as
 * given; an array of `[key, value]` pairs as the object those pairs make;
 * anything else -- another array, a string, nothing -- as `{}`. An array went
 * onto the wire as an array before, which the intake refuses as a turn.
 */
export function argumentsObject(args) {
  if (Array.isArray(args)) {
    const pairs = args.every((p) => Array.isArray(p) && p.length === 2
      && typeof p[0] === "string");
    return pairs ? Object.fromEntries(args) : {};
  }
  return args && typeof args === "object" ? args : {};
}

/**
 * One record, shaped to match `ToolCallOutcome.to_wire()` exactly.
 *
 * `status_code` is always present and always null from here: OpenClaw's tool
 * stream carries no HTTP status, and inventing one is precisely the failure
 * the tri-state exists to prevent. A null status with a real outcome is the
 * honest shape; the contract requires the key, not a number.
 */
export function toWire({ name, args, outcome, status_code = null, entity_ids,
                         ...rest }) {
  const d = {
    name,
    arguments: argumentsObject(args),
    outcome,
    status_code: status_code ?? null,
  };
  for (const key of OPTIONAL_KEYS) {
    const v = rest[key];
    if (v !== undefined && v !== null) d[key] = v;
  }
  // Emitted only when non-empty, and emitted for EVERY outcome including
  // `unknown`. An identity claims nothing about whether the call worked -- it
  // names an entity so something else can go and observe one. Withholding it
  // on `unknown` would suppress the only evidence able to settle that call.
  if (entity_ids && Object.keys(entity_ids).length > 0) {
    d.entity_ids = entity_ids;
  }
  return d;
}

/**
 * A writer bound to a directory, or an inert one when no directory is set.
 *
 * The env var is read per call rather than cached at construction: a host that
 * sets it late still gets capture, and a host that never sets it never gets a
 * stray file. Absence is the normal production case, not an error -- the same
 * plugin stays installed whether or not a rollout is running.
 */
export function createWriter({ dir = null, resolveDir = null,
                               onError = null } = {}) {
  let warned = false;

  // `resolveDir` lets a caller route each record to its OWN directory -- which
  // is what production turn capture needs, because there a trajectory belongs
  // to one turn rather than to one rollout. It receives the record's context
  // (the tool call's host context with its `runId` resolved) and may return
  // null to drop the record.
  //
  // An OPTION rather than a second writer module: the append semantics below
  // are the wire ABI shared with the Python SDK, and a second implementation
  // of them is a second thing to keep true.
  const resolve = resolveDir
    ?? (() => dir ?? process.env[TRAJECTORY_DIR_ENV] ?? null);

  return {
    get active() {
      return Boolean(resolveDir ? true : resolve());
    },
    /** @returns {boolean} whether the record was written. */
    write(record, ctx = undefined) {
      const base = resolve(ctx);
      if (!base) return false;
      const path = join(base, TOOL_CALLS_FILENAME);
      try {
        mkdirSync(dirname(path), { recursive: true });
        // 'a' is O_APPEND: concurrent writers interleave whole lines rather
        // than corrupting each other, which matters because a Gateway runs
        // tools concurrently.
        appendFileSync(path, JSON.stringify(record) + "\n", "utf8");
        return true;
      } catch (err) {
        // Never fail an agent over telemetry. Report once, then stay quiet:
        // a per-call warning on a full disk would bury the agent's own output.
        if (!warned) {
          warned = true;
          if (onError) onError(err);
        }
        return false;
      }
    },
  };
}

/**
 * Read a trajectory back, preserving the two distinctions the report depends on.
 *
 * `null` vs `[]` is load-bearing at BOTH ends: null means "there was no
 * trajectory to read", `[]` means "I read one and it recorded zero calls". The
 * writer's absence and an empty run are different claims.
 *
 * Unparseable lines are COUNTED, never thrown on and never skipped silently.
 * The tally becomes `tool_calls_omitted_count`, whose non-zero value forbids the
 * training grade -- so losing it would let a partly-unreadable trajectory be
 * graded as a complete one.
 */
export function readTrajectory(dir) {
  if (!dir) return { calls: null, malformed: 0 };
  const path = join(dir, TOOL_CALLS_FILENAME);
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return { calls: null, malformed: 0 };
  }
  const calls = [];
  let malformed = 0;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      // The reader the Python end uses builds each row with REQUIRED
      // subscripts and counts anything else as malformed. Mirror that: a row
      // missing either field is not a tool call, it is corruption -- and so
      // is one the contract refuses (`toolCallToWire`: Python's
      // `ToolCallOutcome`), which also scrubs an `unknown` call's status.
      if (row && typeof row === "object" && row.name && row.outcome) {
        calls.push(toolCallToWire(row));
      } else {
        malformed += 1;
      }
    } catch {
      malformed += 1;
    }
  }
  return { calls, malformed };
}

/**
 * Read AND REMOVE `<dir>/outcome.json`: what the agent's own environment
 * stated about the episode that just ran, as `wire.js reportedOutcome` reads
 * it. `{}` when there is no directory, no file, or nothing well-formed in it.
 *
 * REMOVED ONCE READ, because the rollout driver has one trajectory directory
 * for the process and not one per rollout (the Python runner makes a fresh
 * directory each time): a file left behind would grade the next episode with
 * this one's reward. Never throws.
 */
export function takeReportedOutcome(dir) {
  if (!dir) return {};
  const path = join(dir, OUTCOME_FILENAME);
  let data = null;
  try {
    data = parseJsonWithConstants(readFileSync(path, "utf8"));
  } catch {
    /* absent, unreadable or not JSON: the episode stated nothing */
  }
  try {
    rmSync(path, { force: true });
  } catch {
    /* a file we cannot remove is read again; nothing here can fix that */
  }
  return reportedOutcome(data);
}

/**
 * Append one check row to `<dir>/checks.jsonl`. THROWS a ContractError on a
 * malformed row (`checksToWire` says which field), so the agent learns at the
 * call; returns false when there is no directory or the write failed -- a
 * capture failure costs the observation, never the agent's work.
 */
export function appendRecordedCheck(dir, row) {
  const [wire] = checksToWire([row]);
  if (!dir) return false;
  try {
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, CHECKS_FILENAME), `${JSON.stringify(wire)}\n`, "utf8");
    return true;
  } catch {
    return false;
  }
}

/**
 * The checks `appendRecordedCheck` wrote for one rollout: `{checks,
 * unreadable}` -- the rows in the order they first landed, the last row for
 * an id standing, or null when none was recorded; and how many lines could
 * not be read (a write the deadline cut short, a row the contract refuses),
 * which the report states as `checks_dropped`.
 *
 * THE PYTHON SDK READS THE SAME FILE BY THE SAME RULES
 * (`outcomes.py read_recorded_checks`); its suite drives one table of files
 * through both (`tests/test_recorded_checks_parity.py`). Never throws.
 */
export function readRecordedChecks(dir) {
  if (!dir) return { checks: null, unreadable: 0 };
  let text;
  try {
    text = readFileSync(join(dir, CHECKS_FILENAME), "utf8");
  } catch {
    return { checks: null, unreadable: 0 };
  }
  const rows = new Map();
  let unreadable = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const [row] = checksToWire([JSON.parse(line)]);
      rows.set(row.id, row);
    } catch {
      unreadable += 1;
    }
  }
  if (rows.size === 0 && unreadable === 0) return { checks: null, unreadable: 0 };
  return { checks: rows.size ? [...rows.values()] : null, unreadable };
}
