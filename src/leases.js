/**
 * THE LEASES THIS PROCESS HOLDS, written down so a restart can hand them back.
 *
 * ── THE DEFECT THIS EXISTS FOR ────────────────────────────────────────────
 *
 * A lease token lived only in memory. A gateway that died while running
 * rollouts -- killed, crashed, redeployed -- left every rollout it held
 * CLAIMED: unclaimable by anyone until its lease lapsed, up to half an hour
 * later, by which time many were past their deadline and were retired rather
 * than run. Nothing could give them back sooner, because the control plane
 * takes an abandon only from the holder of the lease (one sent without the
 * token could tear down another worker that holds it now).
 *
 * ── WHAT THIS MODULE DOES ─────────────────────────────────────────────────
 *
 *   PRODUCER  `rollout.js:claim` writes each claimed lease down (`hold`)
 *             before the rollout runs, and every path that settles it --
 *             reported, held in the outbox, given back, lease lost -- removes
 *             it (`release`).
 *   CONSUMER  `rollout.js:claim` hands back, before its first claim, every
 *             rollout a process that is GONE still held (`handBack`), through
 *             the abandon route with `flywheel_crash`, so the control plane
 *             requeues it at once.
 *
 * WHERE, AND WHY THERE. `$PERCEPTEYE_HOME/leases/<agent>/`, one file per
 * claimed attempt, 0600 in 0700 directories, beside the `credentials.json`
 * `login` writes: a lease token is a credential, so it lives where this
 * package's other credential lives, never in the outbox (which carries none).
 * The Python SDK writes the same record (`percepteye.lease/v1`) to the same
 * directory under the same file name, so either SDK hands back what the other
 * left.
 *
 * ONLY A HOLDER THAT IS CERTAINLY GONE (`holderAlive`). Another live process
 * on this host serving the same agent, a driver in this process, another host
 * sharing the home: all are left alone, because handing back a rollout a live
 * process is running would end its episode.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync,
  readdirSync, renameSync, statSync, unlinkSync, writeSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";

import { LeaseLost } from "./errors.js";
import { pathSegment, spoolName } from "./outbox.js";
import { percepteyeHome } from "./session.js";

/** Version tag on a held lease; the Python SDK's `_LEASE_SCHEMA`. */
export const LEASE_SCHEMA = "percepteye.lease/v1";

/**
 * Why a rollout a restarted process held is handed back: the flywheel/1
 * contract's closest reason. The process running it went away, which is the
 * flywheel failing, not the agent; the control plane requeues it while
 * attempts remain.
 */
export const LEASE_HANDBACK_REASON = "flywheel_crash";

/** The drivers in THIS process that are running now, by holder id. */
const LIVE_HOLDERS = new Set();

/**
 * One value as one file name, by the Python SDK's `_fs_slug` rule, so both
 * SDKs name an agent's directory and a lease's file identically.
 */
export function fsSlug(value) {
  const safe = [...String(value ?? "")]
    .map((c) => (/[\p{L}\p{N}_.-]/u.test(c) ? c : "_"))
    .join("")
    .replace(/^[._]+|[._]+$/g, "");
  return [...(safe || "unnamed")].slice(0, 120).join("");
}

/** `$PERCEPTEYE_HOME/leases/<agent>`. */
export function leaseDir(agentId, env = process.env) {
  const agent = typeof agentId === "string" && agentId ? fsSlug(agentId) : "agent";
  return join(percepteyeHome(env), "leases", agent);
}

/** The file one claimed attempt's lease is kept in: the rollout id and a
 * digest of its lease, never the token (the Python SDK's `_attempt_key`). */
export function leaseFileName(rolloutId, leaseToken) {
  const digest = createHash("sha256").update(String(leaseToken)).digest("hex").slice(0, 12);
  return `${fsSlug(`${rolloutId}.${digest}`)}.json`;
}

/** `dir` and every missing parent up to `$PERCEPTEYE_HOME`, 0700. */
function privateDirs(dir, levels) {
  const chain = [];
  let d = dir;
  for (let i = 0; i < levels; i += 1) {
    chain.unshift(d);
    d = dirname(d);
  }
  for (const each of chain) {
    mkdirSync(each, { recursive: true, mode: 0o700 });
    try {
      if (statSync(each).mode & 0o077) chmodSync(each, 0o700);
    } catch { /* best effort: the file inside is 0600 regardless */ }
  }
}

/**
 * Whether the process that wrote a held lease may still be running it.
 *
 * TRUE WHENEVER IT CANNOT BE TOLD, because the wrong answer the other way ends
 * a live episode: another host's lease, a record with no usable pid, a pid
 * this user cannot signal. This process's own pid is alive only for a driver
 * here that is running now; anything else under it was left by an earlier
 * process that had the same pid (a restarted container's, say).
 */
export function holderAlive(record, { host = hostname(), pid = process.pid } = {}) {
  if (record?.host !== host) return true;
  const theirs = record?.pid;
  if (!Number.isInteger(theirs) || theirs <= 0) return true;
  if (theirs === pid) return LIVE_HOLDERS.has(record?.holder);
  try {
    process.kill(theirs, 0);
    return true;
  } catch (err) {
    return err?.code !== "ESRCH";
  }
}

/**
 * A lease journal bound to one directory. `outboxDir`, when given, is where
 * this agent's held results are: a lease whose result is there is not handed
 * back, because that result IS the rollout finishing.
 */
export function createLeaseJournal({
  dir, outboxDir = null, logger = null, now = () => Date.now(),
}) {
  const holder = randomUUID();
  LIVE_HOLDERS.add(holder);
  /** rolloutId+token -> the file this driver wrote. */
  const mine = new Map();
  const key = (rollout) => `${rollout?.rolloutId}\n${rollout?.leaseToken}`;
  const warn = (message) => {
    try { logger?.warn?.(message); } catch { /* telemetry */ }
  };
  const drop = (path) => {
    try { unlinkSync(path); } catch { /* already gone */ }
  };

  /** Whether the outbox holds a result for `rolloutId`, under its own name
   * or the per-process name a concurrent spool takes (`outbox.js deliver`). */
  function resultHeld(rolloutId) {
    if (!outboxDir) return false;
    if (existsSync(join(outboxDir, spoolName(rolloutId)))) return true;
    const prefix = `${pathSegment(rolloutId)}.`;
    try {
      return readdirSync(outboxDir).some((n) => n.startsWith(prefix) && n.endsWith(".json"));
    } catch {
      return false;
    }
  }

  return {
    dir,

    /**
     * Write down a lease this process now holds. Never throws: a lease that
     * cannot be written down lapses on its own, as every lease did before.
     */
    hold(rollout) {
      if (!rollout?.rolloutId || !rollout?.leaseToken) return;
      // Running again after `close`: what it holds is a live driver's.
      LIVE_HOLDERS.add(holder);
      const path = join(dir, leaseFileName(rollout.rolloutId, rollout.leaseToken));
      try {
        privateDirs(dir, 3);
        const record = {
          schema: LEASE_SCHEMA,
          rollout_id: rollout.rolloutId,
          lease_token: rollout.leaseToken,
          deadline_ts: Number.isFinite(rollout.deadlineTs) ? rollout.deadlineTs : 0,
          host: hostname(),
          pid: process.pid,
          holder,
          claimed_ts: now() / 1000,
        };
        const tmp = join(dir,
          `.${leaseFileName(rollout.rolloutId, rollout.leaseToken)}.` +
          `${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
        const fd = openSync(tmp, "wx", 0o600);
        try {
          writeSync(fd, JSON.stringify(record));
          closeSync(fd);
          renameSync(tmp, path);
        } catch (err) {
          try { closeSync(fd); } catch { /* already closed */ }
          try { unlinkSync(tmp); } catch { /* never created, or renamed */ }
          throw err;
        }
        mine.set(key(rollout), path);
      } catch (err) {
        warn(
          `[agent-flywheel] rollout ${rollout.rolloutId}'s lease could not be ` +
          `written down (${err?.message ?? err}); if this process stops before ` +
          `it finishes, the rollout waits for its lease to lapse.`,
        );
      }
    },

    /** The rollout is settled; a restart has nothing of it to give back. */
    release(rollout) {
      const path = mine.get(key(rollout));
      if (path === undefined) return;
      mine.delete(key(rollout));
      drop(path);
    },

    /**
     * Give back every rollout a process that is GONE held and did not finish.
     * Resolves to whether any is worth trying again (the control plane could
     * not take the abandon just now). Never rejects.
     */
    async handBack(abandon) {
      let names;
      try {
        names = readdirSync(dir).filter((n) => n.endsWith(".json")).sort();
      } catch {
        return false;           // nothing was ever held here
      }
      const ours = new Set(mine.values());
      let retry = false;
      for (const name of names) {
        const path = join(dir, name);
        if (ours.has(path)) continue;
        let record;
        try {
          record = JSON.parse(readFileSync(path, "utf8"));
        } catch {
          record = null;
        }
        if (!record || typeof record !== "object" || Array.isArray(record)) {
          drop(path);           // written whole or not at all: not a lease
          continue;
        }
        if (record.schema !== LEASE_SCHEMA) continue;  // another SDK's shape
        const rolloutId = record.rollout_id;
        const leaseToken = record.lease_token;
        if (typeof rolloutId !== "string" || !rolloutId
          || typeof leaseToken !== "string" || !leaseToken) {
          drop(path);
          continue;
        }
        if (holderAlive(record)) continue;
        const deadline = Number(record.deadline_ts);
        if (Number.isFinite(deadline) && deadline > 0 && deadline * 1000 <= now()) {
          drop(path);           // nothing can run it any more
          continue;
        }
        if (resultHeld(rolloutId)) {
          drop(path);           // finished: the drain delivers it
          continue;
        }
        try {
          await abandon({ rolloutId, leaseToken, deadlineTs: deadline }, {
            reason: LEASE_HANDBACK_REASON,
            detail: "the agent process that held this rollout stopped before " +
              "finishing it; handed back when it restarted",
          });
        } catch (err) {
          const status = err?.statusCode;
          const final = err instanceof LeaseLost || err?.name === "LeaseLost"
            || (Number.isInteger(status) && status >= 400 && status < 500
              && status !== 408 && status !== 429);
          if (final) drop(path);
          else retry = true;
          warn(
            `[agent-flywheel] could not hand back rollout ${rolloutId}, which ` +
            `a stopped process still held (${err?.message ?? err}); ` +
            (final ? "it is no longer this agent's to give back."
              : "it is tried again before the next claim."),
          );
          continue;
        }
        drop(path);
        try {
          logger?.info?.(
            `[agent-flywheel] handed back rollout ${rolloutId}, which a stopped ` +
            `process still held; the control plane requeues it.`,
          );
        } catch { /* telemetry */ }
      }
      return retry;
    },

    /** This driver is done: what it still holds is a stopped process's. */
    close() {
      LIVE_HOLDERS.delete(holder);
    },
  };
}
