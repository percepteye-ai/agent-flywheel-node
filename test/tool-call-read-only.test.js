// A call's own effect: `read_only` on the tool call the agent executed, the
// Python SDK's `ToolCallOutcome.read_only`. A generic dispatcher tool reads on
// one call and writes on the next; only the agent that ran the call knows
// which. Unstated, the control plane classifies the call from its name.
import "./support/home.js";
import { testEnv } from "./support/home.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

import { flywheel } from "../src/index.js";
import { ContractError, rolloutOutputToWire, toolCallToWire } from "../src/wire.js";
import { toWire } from "../src/trajectory.js";

const quiet = { info() {}, warn() {}, error() {} };
const call = (extra) => ({ name: "call_tool", outcome: "ok", status_code: null, ...extra });

function capturedTools(env, agentId) {
  const root = join(env.PERCEPTEYE_HOME, "captured", agentId);
  const [dir] = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory());
  const p = join(root, dir.name, "tool_calls.jsonl");
  return existsSync(p)
    ? readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
    : [];
}

describe("read_only: the effect of the call that ran", () => {
  it("rides the wire when stated, false included, and is absent when not", () => {
    assert.equal(toolCallToWire(call({ read_only: true })).read_only, true);
    assert.equal(toolCallToWire(call({ read_only: false })).read_only, false);
    assert.equal("read_only" in toolCallToWire(call({ read_only: null })), false);
    assert.equal("read_only" in toolCallToWire(call()), false);
    assert.equal(toWire({ ...call(), args: {}, read_only: false }).read_only, false);
  });

  it("refuses an effect that is not a boolean, as contract.py does", () => {
    for (const bad of ["yes", 1, 0, "true"]) {
      assert.throws(() => toolCallToWire(call({ read_only: bad })), ContractError);
    }
  });

  it("crosses a rollout's output", () => {
    const wire = rolloutOutputToWire({ finalText: "", toolCalls: [
      call({ read_only: true }), call()] });
    assert.deepEqual(wire.tool_calls.map((c) => c.read_only), [true, undefined]);
  });

  it("is recorded from recordToolCall({readOnly})", async () => {
    // Mutation: drop `percepteyeReadOnly` in record.js -- both read back unstated.
    const env = testEnv();
    const fw = flywheel({ agentId: "ro-agent", logger: quiet }, env);
    await fw.turn("hi", async (t) => {
      t.recordToolCall({ name: "call_tool", arguments: { name: "get_balance" },
                         outcome: "ok", readOnly: true });
      t.recordToolCall({ name: "call_tool", arguments: { name: "transfer" },
                         outcome: "ok", readOnly: false });
      t.recordToolCall({ name: "search", outcome: "ok" });
      return "done";
    });
    await fw.close();
    assert.deepEqual(capturedTools(env, "ro-agent").map((c) => c.read_only),
      [true, false, undefined]);
  });
});
