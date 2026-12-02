/**
 * A PROCESS THAT RESTARTS HANDS BACK THE ROLLOUTS IT WAS RUNNING.
 *
 * Lease tokens lived only in memory, so a gateway killed mid-rollout left
 * every rollout it held CLAIMED -- unclaimable by anyone -- until each lease
 * lapsed, up to half an hour later; by then many were past their deadline and
 * were retired instead of run. Each claimed lease is now written down
 * (`$PERCEPTEYE_HOME/leases/<agent>/`), and the next start hands back what a
 * stopped process held, before it claims anything, through the abandon route
 * the control plane requeues from. The Python runner's `_hold_lease` /
 * `_hand_back_orphaned_leases`.
 *
 * Mutation: skip the hand-back in `claim` (or never `hold`) -- red.
 */
import { testHome } from "./support/home.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  mkdirSync, readFileSync, readdirSync, statSync, writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { LeaseLost, TransportError } from "../src/errors.js";
import { LEASE_SCHEMA, leaseDir, leaseFileName } from "../src/leases.js";
import { outboxDir, spoolName } from "../src/outbox.js";
import { createRolloutDriver } from "../src/rollout.js";

const ROLLOUT_JS = fileURLToPath(new URL("../src/rollout.js", import.meta.url));
const ANSWERED = {
  success: true, messages: [{ role: "assistant", content: "the answer" }],
};
const listing = (dir) => { try { return readdirSync(dir).sort(); } catch { return []; } };
const leaseFiles = (home) => listing(leaseDir("a1", { PERCEPTEYE_HOME: home }))
  .filter((n) => n.endsWith(".json"));

/** A control plane that records the order of what it is asked. */
function plane({ queue = [], abandonErrors = [] } = {}) {
  const calls = [];
  return {
    calls,
    transport: {
      agentId: "a1",
      claim: async () => {
        calls.push(["claim"]);
        return { rollouts: queue.splice(0, 1) };
      },
      report: async (r) => { calls.push(["report", r.rolloutId]); },
      abandon: async (r, { reason }) => {
        calls.push(["abandon", r.rolloutId, r.leaseToken, reason]);
        if (abandonErrors.length) throw abandonErrors.shift();
      },
      heartbeat: async () => {},
    },
  };
}

const driverFor = (home, p) => createRolloutDriver({
  env: { PERCEPTEYE_HOME: home },
  transport: p.transport,
  enqueue: async () => ({ enqueued: true }),
});

const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid;

/** A lease as a process that has since stopped wrote it. */
function plant(home, rolloutId, {
  pid = deadPid(), deadlineInS = 120, holder = "gone", host = hostname(),
} = {}) {
  const dir = leaseDir("a1", { PERCEPTEYE_HOME: home });
  mkdirSync(dir, { recursive: true });
  const token = `lt_${rolloutId}`;
  writeFileSync(join(dir, leaseFileName(rolloutId, token)), JSON.stringify({
    schema: LEASE_SCHEMA, rollout_id: rolloutId, lease_token: token,
    deadline_ts: Date.now() / 1000 + deadlineInS, host, pid, holder,
    claimed_ts: Date.now() / 1000,
  }));
}

describe("a restart hands back what a stopped process held", () => {
  it("a killed gateway's rollout goes back, with its own lease, before the next claim", async () => {
    const home = testHome();
    const child = spawn(process.execPath, ["--input-type=module", "-e", `
      import { createRolloutDriver } from ${JSON.stringify(pathToFileURL(ROLLOUT_JS).href)};
      const driver = createRolloutDriver({
        env: { PERCEPTEYE_HOME: ${JSON.stringify(home)} },
        transport: {
          agentId: "a1",
          claim: async () => ({ rollouts: [{
            rolloutId: "r-held", turnInput: "w", leaseToken: "lt_r-held",
            deadlineTs: Date.now() / 1000 + 120,
          }] }),
          report: async () => {}, abandon: async () => {}, heartbeat: async () => {},
        },
        enqueue: async () => ({ enqueued: true }),
      });
      await driver.onSessionStart({ sessionKey: "s1" });
      console.log("running");
      setInterval(() => {}, 1000);
    `], { stdio: ["ignore", "pipe", "inherit"] });
    try {
      await new Promise((resolve, reject) => {
        child.stdout.on("data", (d) => { if (String(d).includes("running")) resolve(); });
        child.on("exit", (code) => reject(new Error(`the gateway exited (${code})`)));
      });
      assert.equal(leaseFiles(home).length, 1,
        "the running gateway never wrote down the lease it held");
    } finally {
      child.kill("SIGKILL");
      await new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) resolve();
        else child.once("exit", resolve);
      });
    }

    const p = plane();
    const driver = driverFor(home, p);
    await driver.claim(1);
    assert.deepEqual(p.calls[0], ["abandon", "r-held", "lt_r-held", "flywheel_crash"],
      `the restarted gateway did not hand back what the dead one held, first: ${JSON.stringify(p.calls)}`);
    assert.deepEqual(leaseFiles(home), [], "a handed-back lease was kept");
    driver.stopTimers();
  });

  it("is owner-only while the rollout runs and gone once it settles", async () => {
    const home = testHome();
    const p = plane({ queue: [{ rolloutId: "r1", turnInput: "w", leaseToken: "lt_r1" }] });
    let seen = null;
    const report = p.transport.report;
    p.transport.report = async (r, o) => {
      const dir = leaseDir("a1", { PERCEPTEYE_HOME: home });
      const [name] = leaseFiles(home);
      seen = {
        file: statSync(join(dir, name)).mode & 0o777,
        dir: statSync(dir).mode & 0o777,
        token: JSON.parse(readFileSync(join(dir, name), "utf8")).lease_token,
      };
      return report(r, o);
    };
    const driver = driverFor(home, p);
    await driver.onSessionStart({ sessionKey: "s1" });
    assert.ok(await driver.onAgentEnd(ANSWERED, { sessionKey: "s1" }));
    // Windows has no POSIX modes (as test/credentials-store.test.js): there
    // the lease is still written, read back and removed.
    assert.deepEqual(seen, process.platform === "win32"
      ? { file: seen.file, dir: seen.dir, token: "lt_r1" }
      : { file: 0o600, dir: 0o700, token: "lt_r1" });
    assert.deepEqual(leaseFiles(home), [], "a settled rollout's lease was left behind");
    driver.stopTimers();
  });

  it("leaves a live holder's lease alone", async () => {
    const home = testHome();
    const live = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"]);
    try {
      plant(home, "r-other-process", { pid: live.pid });
      plant(home, "r-other-host", { host: "somewhere-else" });
      // A driver in THIS process that is running a rollout now.
      const running = plane({ queue: [{ rolloutId: "r-running", turnInput: "w", leaseToken: "lt_r-running" }] });
      const first = driverFor(home, running);
      await first.onSessionStart({ sessionKey: "s1" });

      const p = plane();
      const second = driverFor(home, p);
      await second.claim(1);
      assert.deepEqual(p.calls.filter((c) => c[0] === "abandon"), []);
      assert.equal(leaseFiles(home).length, 3);
      first.stopTimers();
      second.stopTimers();
    } finally {
      live.kill("SIGKILL");
    }
  });

  it("an earlier process with this pid is gone", async () => {
    const home = testHome();
    plant(home, "r-same-pid", { pid: process.pid, holder: "an-earlier-process" });
    const p = plane();
    const driver = driverFor(home, p);
    await driver.claim(1);
    assert.deepEqual(p.calls[0], ["abandon", "r-same-pid", "lt_r-same-pid", "flywheel_crash"]);
    driver.stopTimers();
  });

  it("hands back nothing finished or past its deadline, and drops both", async () => {
    const home = testHome();
    plant(home, "r-late", { deadlineInS: -5 });
    plant(home, "r-done");
    const out = outboxDir("a1", { PERCEPTEYE_HOME: home });
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, spoolName("r-done")), "{}");
    const p = plane();
    p.transport.report = async () => { throw new TransportError("down", { statusCode: 503 }); };
    const driver = driverFor(home, p);
    await driver.claim(1);
    assert.deepEqual(p.calls.filter((c) => c[0] === "abandon"), []);
    assert.deepEqual(leaseFiles(home), []);
    driver.stopTimers();
  });

  it("keeps a lease the control plane could not take, and drops one it refused", async () => {
    const home = testHome();
    plant(home, "r-gone");
    plant(home, "r-outage");
    const p = plane({ abandonErrors: [
      new LeaseLost("HTTP 410: lease lost"),
      new TransportError("HTTP 503: restarting", { statusCode: 503 }),
    ] });
    const driver = driverFor(home, p);
    await driver.claim(1);
    assert.deepEqual(leaseFiles(home), [leaseFileName("r-outage", "lt_r-outage")]);
    await driver.claim(1);
    assert.deepEqual(leaseFiles(home), []);
    assert.deepEqual(p.calls.filter((c) => c[0] === "abandon").map((c) => c[1]),
      ["r-gone", "r-outage", "r-outage"]);
    // And only while something was left to give back.
    await driver.claim(1);
    assert.equal(p.calls.filter((c) => c[0] === "abandon").length, 3);
    driver.stopTimers();
  });
});
