import "./support/home.js";
import { testEnv } from "./support/home.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import diagnostics from "node:diagnostics_channel";
import { createServer, request as httpRequest } from "node:http";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

import {
  currentTurn, flywheel, recordCheck, recordToolCall, ToolCallBlocked,
} from "../src/index.js";
import { flywheelMiddleware } from "../src/adapters/ai-sdk.js";
import { applyToolDescriptions } from "../src/adapters/langchain.js";

const quiet = { info() {}, warn() {}, error() {} };

function captured(env, agentId) {
  const root = join(env.PERCEPTEYE_HOME, "captured", agentId);
  const dirs = existsSync(root)
    ? readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory())
    : [];
  return dirs.map((d) => {
    const read = (f) => {
      const p = join(root, d.name, f);
      return existsSync(p) ? readFileSync(p, "utf8") : null;
    };
    const lines = (f) => (read(f) ?? "").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    return {
      turnId: d.name,
      turns: lines("turns.jsonl"),
      tools: lines("tool_calls.jsonl"),
      conversationId: read("conversation_id"),
    };
  });
}

describe("flywheel().turn(): a production turn through the plugin's own lanes", () => {
  it("captures the task, the answer and every tool call, with no key and no network", async () => {
    const env = testEnv();
    const fw = flywheel({ agentId: "support-agent", logger: quiet }, env);
    assert.equal(fw.mode, "production");
    const answer = await fw.turn("refund order 42", async (t) => {
      assert.equal(t.input, "refund order 42");
      assert.equal(t.conversationId, "conv-1");
      assert.equal(t.model, null, "nothing approved: the agent keeps its own model");
      assert.equal(t.systemPrompt("mine"), "mine");
      assert.equal(currentTurn(), t, "the turn is reachable without a handle");
      t.recordToolCall({
        name: "refund", arguments: { order: 42 },
        outcome: "failed", statusCode: 200, error: "permission denied",
      });
      recordToolCall({ name: "lookup", arguments: { order: 42 }, result: { id: "a1b2c3d4e5f6" } });
      return "Refund could not be issued.";
    }, { conversationId: "conv-1" });
    assert.equal(answer, "Refund could not be issued.");
    await fw.close();

    const [turn, ...rest] = captured(env, "support-agent");
    assert.equal(rest.length, 0);
    assert.equal(turn.conversationId, "conv-1");
    assert.deepEqual(turn.turns.map((r) => [r.kind, r.text]), [
      ["task", "refund order 42"], ["answer", "Refund could not be issued."],
    ]);
    // A STATED verdict is taken as stated: an HTTP 200 that was a denial.
    assert.deepEqual(
      [turn.tools[0].outcome, turn.tools[0].status_code, turn.tools[0].error],
      ["failed", 200, "permission denied"]);
    // An unstated one is read from the result, and a returned result is never
    // rounded up to `ok`.
    assert.equal(turn.tools[1].outcome, "unknown");
    assert.deepEqual(turn.tools[1].entity_ids, { id: "a1b2c3d4e5f6" });
  });

  it("closes a turn whose agent threw, with no answer, and rethrows", async () => {
    const env = testEnv();
    const fw = flywheel({ agentId: "a", logger: quiet }, env);
    await assert.rejects(fw.turn("hi", async () => { throw new Error("boom"); }), /boom/);
    const [turn] = captured(env, "a");
    assert.deepEqual(turn.turns.map((r) => r.kind), ["task"]);
  });

  it("records nothing outside a turn", () => {
    assert.equal(currentTurn(), null);
    assert.equal(recordToolCall({ name: "x", outcome: "ok" }), false);
  });

  it("refuses serve() in production mode, naming the switch", async () => {
    const fw = flywheel({ agentId: "a", logger: quiet }, testEnv());
    await assert.rejects(fw.serve(async () => "x"), /PERCEPTEYE_AGENT_MODE=training/);
  });

  it("refuses to start without an agent name, and takes PERCEPTEYE_AGENT_ID", () => {
    assert.throws(() => flywheel({ logger: quiet }, testEnv()), /PERCEPTEYE_AGENT_ID/);
    assert.equal(flywheel({ logger: quiet }, testEnv({ PERCEPTEYE_AGENT_ID: "env-agent" })).mode,
      "production");
  });

  it("captures nothing with capture turned off, and still runs the turn", async () => {
    const env = testEnv({ PERCEPTEYE_CAPTURE: "0" });
    const fw = flywheel({ agentId: "a", logger: quiet }, env);
    assert.equal(await fw.turn("hi", async () => "ok"), "ok");
    assert.deepEqual(captured(env, "a"), []);
  });
});

/**
 * A control plane and a rollout gateway in one local server: the routes the
 * transport calls, and `/llm/...` standing in for the gateway the rollout
 * samples through.
 */
async function fakeControlPlane({ rollouts = [], policy = {}, prompt = {}, revoked = [] } = {}) {
  const seen = { reports: [], abandons: [], llm: 0, hosted: 0, claims: 0, agents: [] };
  const queue = [...rollouts];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const json = body ? JSON.parse(body) : null;
    const send = (status, payload) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    };
    const path = new URL(req.url, "http://x").pathname;
    if (path.startsWith("/llm/")) {
      if (path.includes("/hosted/")) seen.hosted += 1; else seen.llm += 1;
      if (path.includes("/refused/")) return send(500, { detail: "refused" });
      if (path.includes("/slow/")) await new Promise((r) => setTimeout(r, 400));
      return send(200, { choices: [{ message: { role: "assistant", content: "ok" } }] });
    }
    const route = path.replace(/^\/api\/flywheel\/v1/, "");
    if (route === "/health") return send(200, { contract_versions_supported: ["flywheel/1"] });
    if (route === "/agents") {
      seen.agents.push(json);
      return send(200, { agent_id: json.agent_id, accepted: true });
    }
    if (/^\/agents\/[^/]+\/capture$/.test(route)) return send(200, { enabled: false });
    if (route === "/policy/current") return send(200, typeof policy === "function" ? policy(base) : policy);
    if (route === "/prompt/current") return send(200, prompt);
    if (route === "/rollouts/claim") {
      seen.claims += 1;
      const next = queue.shift();
      return send(200, { rollouts: next ? [next(base)] : [], poll_after_ms: 50 });
    }
    const m = route.match(/^\/rollouts\/([^/]+)\/(result|abandon|heartbeat)$/);
    if (m) {
      if (m[2] === "heartbeat" && revoked.includes(m[1])) {
        return send(410, { detail: "lease revoked" });
      }
      if (m[2] === "result") seen.reports.push({ id: m[1], ...json });
      if (m[2] === "abandon") seen.abandons.push({ id: m[1], ...json });
      return send(200, { ok: true, lease_expires_ts: Date.now() / 1000 + 600 });
    }
    return send(404, { detail: "not here" });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base, seen,
    close: () => new Promise((r) => { server.close(r); server.closeAllConnections(); }),
  };
}

const rollout = (id, input) => (base) => ({
  rollout_id: id,
  turn_input: input,
  llm_url: `${base}/llm/${id}/v1`,
  api_key: `rk_${id}`,
  artifacts_dir: "",
  lease_token: `lt_${id}`,
  lease_expires_ts: Date.now() / 1000 + 600,
  deadline_ts: Date.now() / 1000 + 600,
});

const trainingEnv = (base) => testEnv({
  PERCEPTEYE_AGENT_MODE: "training",
  PERCEPTEYE_API_KEY: "pefw_test",
  PERCEPTEYE_CONTROL_PLANE_URL: `${base}/api/flywheel/v1`,
  PERCEPTEYE_TRAJECTORY_DIR: "",
});

describe("flywheel().turn(): the approved pair, handed to the agent", () => {
  const APPROVED_PROMPT = {
    name: "support-agent", version: 3, sha256: "a".repeat(64),
    text: "You are a careful support agent.", candidate_kind: "replacement",
    status: "approved", model_prompt_checksum: "a".repeat(64), stale_baseline: false,
  };
  const served = (endpoint) => (base) => ({
    arm: "candidate", reason: "certified", candidate_available: true,
    endpoint: typeof endpoint === "function" ? endpoint(base) : endpoint,
    model: { uri: "gs://bucket/ckpt-7" },
    prompt: { pins: { p1: {} }, digest: "d".repeat(16), captured_at: "now" },
    bundle_digest: "b".repeat(64), resolved_at: "2026-11-20T00:00:00+00:00",
    ttl_s: 60.0, serving_generation: "0123456789abcdef",
  });
  const productionEnv = (base, extra = {}) => testEnv({
    PERCEPTEYE_API_KEY: "pefw_test",
    PERCEPTEYE_CONTROL_PLANE_URL: `${base}/api/flywheel/v1`,
    ...extra,
  });
  async function ready(fw, ms = 5_000) {
    const until = performance.now() + ms;
    while (!fw.plugin.serving.resolved && performance.now() < until) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.ok(fw.plugin.serving.resolved, "the serving policy was never read");
  }

  it("hands the approved prompt and the approved model, keyed by this agent's key at the control plane's own gateway", async () => {
    const cp = await fakeControlPlane({
      policy: served((base) => ({
        base_url: `${base}/llm/v1/agents/support-agent/v1`, model: "ckpt-7",
        api_key_env: "PERCEPTEYE_API_KEY",
      })),
      prompt: APPROVED_PROMPT,
    });
    try {
      const fw = flywheel({ agentId: "support-agent", logger: quiet }, productionEnv(cp.base));
      await ready(fw);
      await fw.turn("hi", async (t) => {
        assert.equal(t.systemPrompt("mine"), "You are a careful support agent.");
        assert.deepEqual(t.model, {
          baseURL: `${cp.base}/llm/v1/agents/support-agent/v1`, apiKey: "pefw_test", model: "ckpt-7",
        });
        return "ok";
      });
      await fw.close();
    } finally {
      await cp.close();
    }
  });

  it("hands the tool descriptions approved WITH the prompt, and the adapters apply them", async () => {
    // Design 2026-11-21, contract B. Mutations: drop the symbol from the
    // prompt hook's result -- red; drop transformParams -- red.
    const tools = { lookup: "Look the order up first.", refund: "Refund only shipped orders." };
    const cp = await fakeControlPlane({
      policy: served({ base_url: "https://gpu.example/v1", model: "ckpt-7" }),
      prompt: { ...APPROVED_PROMPT, tool_descriptions: tools },
    });
    try {
      const fw = flywheel({ agentId: "support-agent", logger: quiet }, productionEnv(cp.base));
      await ready(fw);
      await fw.turn("hi", async (t) => {
        assert.deepEqual(t.toolDescriptions, tools);
        assert.equal(t.toolDescription("lookup", "mine"), tools.lookup);
        assert.equal(t.toolDescription("unnamed", "mine"), "mine");
        const params = { prompt: [], tools: [
          { type: "function", name: "lookup", description: "old", inputSchema: {} },
          { type: "function", name: "other", description: "kept", inputSchema: {} },
        ] };
        const sent = await flywheelMiddleware().transformParams({ params });
        assert.deepEqual(sent.tools.map((x) => x.description), [tools.lookup, "kept"]);
        assert.equal(params.tools[0].description, "old", "the caller's params are not edited");
        class Tool { constructor(name) { this.name = name; this.description = "old"; } }
        const original = new Tool("refund");
        const [bound] = applyToolDescriptions([original]);
        assert.ok(bound instanceof Tool);
        assert.equal(bound.description, tools.refund);
        assert.equal(original.description, "old");
        return "ok";
      });
      await fw.close();
    } finally {
      await cp.close();
    }
  });

  it("hands no tool descriptions when the bundle ships none, and changes no tool", async () => {
    const cp = await fakeControlPlane({
      policy: served({ base_url: "https://gpu.example/v1", model: "ckpt-7" }),
      prompt: APPROVED_PROMPT,
    });
    try {
      const fw = flywheel({ agentId: "support-agent", logger: quiet }, productionEnv(cp.base));
      await ready(fw);
      await fw.turn("hi", async (t) => {
        assert.equal(t.toolDescriptions, null);
        const params = { prompt: [], tools: [{ type: "function", name: "lookup", description: "old" }] };
        assert.equal(await flywheelMiddleware().transformParams({ params }), params);
        return "ok";
      });
      await fw.close();
    } finally {
      await cp.close();
    }
  });

  it("never sends this agent's key to an endpoint of yours: the credential is yours to give", async () => {
    const policy = served({ base_url: "https://gpu.example/v1", model: "ckpt-7" });
    const cp = await fakeControlPlane({ policy, prompt: APPROVED_PROMPT });
    try {
      const fw = flywheel({ agentId: "a", logger: quiet }, productionEnv(cp.base));
      await ready(fw);
      await fw.turn("hi", async (t) => {
        assert.deepEqual(t.model, { baseURL: "https://gpu.example/v1", apiKey: null, model: "ckpt-7" });
        return "ok";
      });
      const mine = flywheel({ agentId: "a", servedModelApiKey: "sk-mine", logger: quiet },
        productionEnv(cp.base));
      await ready(mine);
      await mine.turn("hi", async (t) => {
        assert.equal(t.model.apiKey, "sk-mine");
        return "ok";
      });
    } finally {
      await cp.close();
    }
  });

  it("hands over nothing when switched off, and the agent keeps its own", async () => {
    const policy = served({ base_url: "https://gpu.example/v1", model: "ckpt-7" });
    const cp = await fakeControlPlane({ policy, prompt: APPROVED_PROMPT });
    try {
      const fw = flywheel({ agentId: "a", logger: quiet }, productionEnv(cp.base, {
        PERCEPTEYE_APPLY_PROMPT: "0", PERCEPTEYE_APPLY_MODEL: "0",
      }));
      await ready(fw);
      await fw.turn("hi", async (t) => {
        assert.equal(t.systemPrompt("mine"), "mine");
        assert.equal(t.model, null);
        return "ok";
      });
    } finally {
      await cp.close();
    }
  });
});

describe("flywheel().serve(): training rollouts through the one rollout lane", () => {
  it("runs the task on the rollout's own gateway and reports the answer, the tool calls and the observed model-call count", async () => {
    const cp = await fakeControlPlane({ rollouts: [rollout("r1", "close ticket 7")] });
    try {
      const fw = flywheel({ agentId: "support-agent", logger: quiet }, trainingEnv(cp.base));
      assert.equal(fw.mode, "training");
      let seenTurn = null;
      await fw.serve(async (t) => {
        seenTurn = t;
        assert.equal(t.input, "close ticket 7");
        assert.equal(t.rolloutId, "r1");
        // The rollout's gateway, reached through the local relay that rides
        // out a Mission Control restart (gateway-relay.js): the calls below
        // arrive at `${cp.base}/llm/r1/v1` (cp.seen.llm / cp.seen.hosted).
        assert.match(t.model.baseURL, /^http:\/\/127\.0\.0\.1:\d+\/r\/[\w-]+$/);
        assert.deepEqual({ ...t.model, baseURL: null }, {
          baseURL: null, apiKey: "rk_r1", model: "policy",
        });
        for (let i = 0; i < 2; i += 1) {
          await fetch(`${t.model.baseURL}/chat/completions`, {
            method: "POST", body: "{}", headers: { authorization: `Bearer ${t.model.apiKey}` },
          });
        }
        // A model that is NOT the policy (a judge, a simulator): not counted.
        await fetch(`${t.model.baseURL}/hosted/openai/chat/completions`, { method: "POST", body: "{}" });
        t.recordToolCall({ name: "close_ticket", arguments: { id: 7 }, outcome: "ok", statusCode: 200 });
        return "Closed.";
      }, { maxRollouts: 1 });
      assert.ok(seenTurn, "the agent ran");
      assert.equal(cp.seen.reports.length, 1);
      const [report] = cp.seen.reports;
      assert.equal(report.id, "r1");
      assert.equal(report.final_text, "Closed.");
      assert.equal(report.tool_calls.length, 1);
      assert.equal(report.tool_calls[0].name, "close_ticket");
      assert.equal(report.llm_call_count, 2, "two policy calls, the hosted one excluded");
      assert.equal(cp.seen.llm, 2);
      assert.equal(cp.seen.hosted, 1);
      assert.equal(cp.seen.abandons.length, 0);
      await fw.close();
    } finally {
      await cp.close();
    }
  });

  it("reports no verdict for a task whose function merely returned", async () => {
    // RETURNING IS NOT PASSING. `success` started at `true`, so this report
    // said `success: true` with no check recorded, and a reward that reads
    // the agent's verdict passed every task that came back. The Python
    // runner sends no `success` for a returned answer (`_coerce_output`).
    const cp = await fakeControlPlane({
      rollouts: [rollout("r3", "x"), rollout("r4", "x")],
    });
    try {
      const fw = flywheel({ agentId: "a", logger: quiet }, trainingEnv(cp.base));
      const answers = ["Closed.", { text: "Closed." }];
      await fw.serve(async () => answers.shift(), { maxRollouts: 2 });
      assert.equal(cp.seen.reports.length, 2);
      for (const report of cp.seen.reports) {
        assert.equal(report.final_text, "Closed.");
        assert.equal("success" in report, false, "no verdict was stated");
      }
      assert.equal(cp.seen.abandons.length, 0);
      await fw.close();
    } finally {
      await cp.close();
    }
  });

  it("reports the verdict the agent states, passed or failed", async () => {
    const cp = await fakeControlPlane({
      rollouts: [rollout("r5", "x"), rollout("r6", "x"), rollout("r7", "x")],
    });
    try {
      const fw = flywheel({ agentId: "a", logger: quiet }, trainingEnv(cp.base));
      // Only a boolean is a verdict: "yes" is not one, and is never coerced.
      const answers = [
        { text: "Done.", success: true }, { text: "Could not.", success: false },
        { text: "Maybe.", success: "yes" },
      ];
      await fw.serve(async () => answers.shift(), { maxRollouts: 3 });
      const stated = Object.fromEntries(
        cp.seen.reports.map((r) => [r.final_text, r.success]));
      assert.deepEqual(stated, { "Done.": true, "Could not.": false, "Maybe.": undefined });
      // A failure the agent STATED is a real attempt the policy failed: it
      // trains, so it carries no exclusion. Only a throw does.
      assert.ok(cp.seen.reports.every((r) => !("exclusion" in r)));
      await fw.close();
    } finally {
      await cp.close();
    }
  });

  it("reports an agent that threw as entrypoint_error, never hands it back", async () => {
    // AS THE PYTHON RUNNER REPORTS AN ENTRYPOINT THAT RAISED: failed, and
    // excluded `entrypoint_error` with the error as `Name: message`. It was
    // `success: false` alone, which reads as a task the policy failed and
    // trains as one; a crash in the agent's code says nothing about the
    // policy. The calls answered before the throw are still counted.
    const cp = await fakeControlPlane({
      rollouts: [rollout("r2", "x"), rollout("r8", "x"), rollout("r9", "x")],
    });
    try {
      const fw = flywheel({ agentId: "a", logger: quiet }, trainingEnv(cp.base));
      const agents = {
        r2: async (t) => {
          await fetch(`${t.model.baseURL}/chat/completions`, {
            method: "POST", body: "{}", headers: { authorization: `Bearer ${t.model.apiKey}` },
          });
          throw new Error("agent bug");
        },
        r8: async () => { throw new TypeError("x is not a function"); },
        // Anything can be thrown; it is still said, never a second throw.
        r9: async () => { throw "just a string"; }, // eslint-disable-line no-throw-literal
      };
      await fw.serve((t) => agents[t.rolloutId](t), { maxRollouts: 3 });
      assert.equal(cp.seen.reports.length, 3);
      const by = Object.fromEntries(cp.seen.reports.map((r) => [r.id, r]));
      for (const [id, detail] of [
        ["r2", "Error: agent bug"], ["r8", "TypeError: x is not a function"],
        ["r9", "Error: just a string"],
      ]) {
        assert.equal(by[id].success, false);
        assert.equal(by[id].final_text, "");
        assert.deepEqual(by[id].exclusion, { reason: "entrypoint_error", detail });
      }
      assert.equal(by.r2.llm_call_count, 1, "the call answered before the throw");
      assert.equal(cp.seen.abandons.length, 0);
    } finally {
      await cp.close();
    }
  });

  it("reports no model-call count when the agent never called the rollout's model", async () => {
    const cp = await fakeControlPlane({ rollouts: [rollout("r3", "x")] });
    try {
      const fw = flywheel({ agentId: "a", logger: quiet }, trainingEnv(cp.base));
      await fw.serve(async () => "answered from somewhere else", { maxRollouts: 1 });
      const [report] = cp.seen.reports;
      assert.equal(report.final_text, "answered from somewhere else");
      assert.equal(report.llm_call_count, undefined,
        "no observed call is no count, never a claimed zero");
      // AND SAID, by name: what was watched, and why there is no count.
      // Mutation: drop the event from onAgentEnd -> red.
      const [event] = report.events;
      assert.equal(event.kind, "llm_calls_uncounted");
      assert.deepEqual(event.counted_through, ["fetch/undici", "node:http"]);
      assert.match(event.detail, /through fetch\/undici, node:http: no provider-call start/);
    } finally {
      await cp.close();
    }
  });

  it("runs rollouts one after another until maxRollouts, then stops claiming", async () => {
    const cp = await fakeControlPlane({
      rollouts: [rollout("r4", "a"), rollout("r5", "b"), rollout("r6", "c")],
    });
    try {
      const fw = flywheel({ agentId: "a", logger: quiet }, trainingEnv(cp.base));
      const inputs = [];
      await fw.serve(async (t) => { inputs.push(t.input); return t.input; }, { maxRollouts: 2 });
      assert.deepEqual(inputs, ["a", "b"]);
      assert.deepEqual(cp.seen.reports.map((r) => r.final_text), ["a", "b"]);
    } finally {
      await cp.close();
    }
  });

  it("leaves fetch alone and stops watching when serve() returns", async () => {
    const before = globalThis.fetch;
    const channels = ["undici:request:create", "http.client.request.start"];
    const cp = await fakeControlPlane({ rollouts: [rollout("r7", "a")] });
    try {
      const fw = flywheel({ agentId: "a", logger: quiet }, trainingEnv(cp.base));
      let during = null;
      await fw.serve(async () => {
        assert.equal(globalThis.fetch, before, "fetch is never replaced");
        during = channels.map((c) => diagnostics.channel(c).hasSubscribers);
        return "x";
      }, { maxRollouts: 1 });
      assert.deepEqual(during, [true, true]);
      assert.equal(globalThis.fetch, before);
      assert.deepEqual(channels.map((c) => diagnostics.channel(c).hasSubscribers), [false, false]);
    } finally {
      await cp.close();
    }
  });

  it("counts a client that took fetch BEFORE serve() started, and node:http clients", async () => {
    // The OpenAI and Anthropic SDKs read `fetch` once, when the client is
    // CONSTRUCTED -- before serve(), in the ordinary layout. Wrapping
    // globalThis.fetch during serve() never saw them, and every rollout was
    // held out as llm_calls_unobserved. Mutation: back to the fetch wrapper
    // -> no count, red.
    class EarlyClient {
      constructor() { this.fetch = globalThis.fetch; }
      create(baseURL) {
        return this.fetch.call(undefined, `${baseURL}/chat/completions`, {
          method: "POST", body: "{}", headers: { "content-type": "application/json" },
        });
      }
    }
    const client = new EarlyClient();
    const viaHttp = (baseURL) => new Promise((resolve, reject) => {
      const req = httpRequest(`${baseURL}/chat/completions`, {
        method: "POST", headers: { "content-type": "application/json" },
      }, (res) => { res.resume(); res.on("end", resolve); });
      req.on("error", reject);
      req.end("{}");
    });
    const cp = await fakeControlPlane({ rollouts: [rollout("r8", "a")] });
    try {
      const fw = flywheel({ agentId: "a", logger: quiet }, trainingEnv(cp.base));
      await fw.serve(async (t) => {
        await (await client.create(t.model.baseURL)).text();
        await viaHttp(t.model.baseURL);
        // Not the policy: neither stack counts it.
        await viaHttp(`${t.model.baseURL}/hosted/judge`);
        return "x";
      }, { maxRollouts: 1 });
      const [report] = cp.seen.reports;
      assert.equal(report.llm_call_count, 2);
      assert.equal(report.events, undefined, "a whole count needs no statement");
      assert.equal(cp.seen.llm, 2);
      assert.equal(cp.seen.hosted, 1);
    } finally {
      await cp.close();
    }
  });

  it("reports the checks recorded before its deadline cut, and says the SDK cut it", async () => {
    // A rollout cut off at its deadline returns nothing; the checks it had
    // recorded are what say how far it got. Mutations: skip the recorded
    // checks in expire -> no checks, red; drop stateTheCut -> no
    // termination, red.
    const cut = (base) => ({
      ...rollout("r9", "a")(base),
      deadline_ts: Date.now() / 1000 + 10 + 0.8,
    });
    const cp = await fakeControlPlane({ rollouts: [cut] });
    try {
      const fw = flywheel({ agentId: "a", logger: quiet }, trainingEnv(cp.base));
      await fw.serve(async (t) => {
        assert.equal(t.recordCheck({ id: "db_state", status: "measured", value: 0, basis: "env" }), true);
        assert.equal(recordCheck({ id: "reply_sent", status: "measured", value: 1 }), true);
        t.recordCheck({ id: "db_state", status: "measured", value: 0.5, basis: "env" });
        await new Promise((resolve) => t.signal.addEventListener("abort", resolve));
        return "late";
      }, { maxRollouts: 1 });
      // The cut is reported by the deadline's own path, which the abort
      // that ends the agent can outrun.
      for (let i = 0; i < 100 && cp.seen.reports.length === 0; i += 1) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const [report] = cp.seen.reports;
      assert.equal(report.exclusion.reason, "deadline_exceeded");
      assert.deepEqual(report.checks, [
        { id: "db_state", status: "measured", value: 0.5, basis: "env" },
        { id: "reply_sent", status: "measured", value: 1 },
      ]);
      assert.deepEqual(report.termination, {
        class: "time_limit",
        detail: "the SDK stopped the agent 10s before the rollout's deadline, to report it",
      });
      assert.equal(report.events[0].kind, "llm_calls_uncounted");
    } finally {
      await cp.close();
    }
  });

  it("reports recorded checks from a finished rollout, and records none outside one", async () => {
    const cp = await fakeControlPlane({ rollouts: [rollout("r10", "a")] });
    try {
      const fw = flywheel({ agentId: "a", logger: quiet }, trainingEnv(cp.base));
      assert.equal(recordCheck({ id: "x", status: "measured", value: 1 }), false);
      await fw.serve(async (t) => {
        assert.throws(() => t.recordCheck({ id: "x", status: "finished" }), /status must be one of/);
        t.recordCheck({ id: "x", status: "measured", value: 1 });
        return "done";
      }, { maxRollouts: 1 });
      const [report] = cp.seen.reports;
      assert.deepEqual(report.checks, [{ id: "x", status: "measured", value: 1 }]);
      assert.equal(report.termination, undefined, "a finished rollout states no cut");
      assert.equal(await fw.turn("hi", (t) => String(t.recordCheck({ id: "y", status: "measured" }))), "false");
    } finally {
      await cp.close();
    }
  });

  it("counts the calls answered and not one the gateway refused, on either stack", async () => {
    // A call answered >= 400 served no completion, so the gateway recorded
    // none: it is not in the count, and it does not void the calls that were
    // answered (THE rule both SDKs count by, `model-calls.js answered`).
    // Mutations: read every response as completed -> 3, red; withhold the
    // whole count when one call errored -> undefined, red.
    const viaHttp = (url) => new Promise((resolve, reject) => {
      const req = httpRequest(url, {
        method: "POST", headers: { "content-type": "application/json" },
      }, (res) => { res.resume(); res.on("end", resolve); });
      req.on("error", reject);
      req.end("{}");
    });
    const cp = await fakeControlPlane({
      rollouts: [rollout("r11", "fetch"), rollout("r12", "http")],
    });
    try {
      const fw = flywheel({ agentId: "a", logger: quiet }, trainingEnv(cp.base));
      await fw.serve(async (t) => {
        const call = async (path) => {
          const url = `${t.model.baseURL}${path}`;
          if (t.input === "fetch") {
            await (await fetch(url, { method: "POST", body: "{}" })).text();
          } else {
            await viaHttp(url);
          }
        };
        await call("/chat/completions");
        await call("/refused/chat/completions");
        await call("/chat/completions");
        return "x";
      }, { maxRollouts: 2 });
      assert.equal(cp.seen.llm, 6);
      assert.equal(cp.seen.reports.length, 2);
      for (const report of cp.seen.reports) {
        assert.equal(report.llm_call_count, 2, report.id);
        assert.equal(report.events, undefined, report.id);
      }
    } finally {
      await cp.close();
    }
  });

  it("counts the calls answered when the agent returns with one still in flight, and names it", async () => {
    // An agent that returned without awaiting a call: that call was not
    // answered by its end, so it is not counted and voids nothing (the
    // Python SDK's rule; `tests/test_policy_call_count_parity.py` drives
    // both), and the rollout says so. Mutation: void the count for an
    // unended call -> undefined, red.
    const cp = await fakeControlPlane({ rollouts: [rollout("r14", "a")] });
    let pending;
    try {
      const fw = flywheel({ agentId: "a", logger: quiet }, trainingEnv(cp.base));
      await fw.serve(async (t) => {
        await (await fetch(`${t.model.baseURL}/chat/completions`, {
          method: "POST", body: "{}" })).text();
        pending = fetch(`${t.model.baseURL}/slow/chat/completions`, {
          method: "POST", body: "{}" }).then((r) => r.text(), () => null);
        await new Promise((r) => setTimeout(r, 50));
        return "x";
      }, { maxRollouts: 1 });
      const [report] = cp.seen.reports;
      assert.equal(report.llm_call_count, 1);
      assert.deepEqual(report.events.map((e) => [e.kind, e.in_flight]),
        [["llm_calls_in_flight", 1]]);
    } finally {
      await pending;
      await cp.close();
    }
  });

  it("says why when every call the gateway was sent was refused", async () => {
    // Nothing answered is no count, never an asserted zero, and said.
    const cp = await fakeControlPlane({ rollouts: [rollout("r13", "a")] });
    try {
      const fw = flywheel({ agentId: "a", logger: quiet }, trainingEnv(cp.base));
      await fw.serve(async (t) => {
        await (await fetch(`${t.model.baseURL}/refused/chat/completions`, {
          method: "POST", body: "{}" })).text();
        return "x";
      }, { maxRollouts: 1 });
      const [report] = cp.seen.reports;
      assert.equal(report.llm_call_count, undefined);
      const [event] = report.events;
      assert.equal(event.kind, "llm_calls_uncounted");
      assert.match(event.detail, /no model call was answered/);
    } finally {
      await cp.close();
    }
  });

  it("reports the calls answered before its deadline cut", async () => {
    // The cut used to drop the count with the run, so a rollout that ran
    // out of time was held out as llm_calls_unobserved however many calls
    // the gateway had served. Mutation: abandon the count at the cut (the
    // old path) -> undefined and an event, red.
    const cut = (base) => ({
      ...rollout("r14", "a")(base),
      deadline_ts: Date.now() / 1000 + 10 + 0.8,
    });
    const cp = await fakeControlPlane({ rollouts: [cut] });
    try {
      const fw = flywheel({ agentId: "a", logger: quiet }, trainingEnv(cp.base));
      await fw.serve(async (t) => {
        for (const path of ["/chat/completions", "/refused/chat/completions",
          "/chat/completions"]) {
          await (await fetch(`${t.model.baseURL}${path}`, {
            method: "POST", body: "{}" })).text();
        }
        await new Promise((resolve) => t.signal.addEventListener("abort", resolve));
        return "late";
      }, { maxRollouts: 1 });
      for (let i = 0; i < 100 && cp.seen.reports.length === 0; i += 1) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const [report] = cp.seen.reports;
      assert.equal(report.exclusion.reason, "deadline_exceeded");
      assert.equal(report.llm_call_count, 2);
      assert.equal(report.events, undefined);
    } finally {
      await cp.close();
    }
  });

  it("stops when its signal aborts", async () => {
    const cp = await fakeControlPlane({ rollouts: [] });
    try {
      const fw = flywheel({ agentId: "a", logger: quiet }, trainingEnv(cp.base));
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 50);
      await fw.serve(async () => "x", { signal: ac.signal });
      assert.equal(cp.seen.reports.length, 0);
    } finally {
      await cp.close();
    }
  });

  it("refuses a tool call once the rollout's lease is revoked, through the adapter, and records nothing for it", async () => {
    const { flywheelTools } = await import("../src/adapters/ai-sdk.js");
    const cp = await fakeControlPlane({ rollouts: [rollout("r8", "a")] });
    try {
      const fw = flywheel({ agentId: "a", logger: quiet }, trainingEnv(cp.base));
      let ran = false;
      const tools = flywheelTools({ write: { execute: async () => { ran = true; return "ok"; } } });
      let refusal = null;
      await fw.serve(async (t) => {
        // What the lane does when a heartbeat answers 410 for a started run.
        fw.plugin.rollouts.revokedRuns.set(`percepteye-rollout-${t.rolloutId}`, null);
        try {
          await tools.write.execute({}, { toolCallId: "c1" });
        } catch (err) {
          refusal = err;
        }
        return "done";
      }, { maxRollouts: 1 });
      assert.ok(refusal instanceof ToolCallBlocked, `expected ToolCallBlocked, got ${refusal}`);
      assert.equal(ran, false, "the side effect never ran");
    } finally {
      await cp.close();
    }
  });

  it("registers as the framework API, in both lanes -- never as the OpenClaw plugin", async () => {
    const cp = await fakeControlPlane({ rollouts: [rollout("r9", "a")] });
    try {
      const training = flywheel({ agentId: "a", framework: "langchain", logger: quiet }, trainingEnv(cp.base));
      await training.serve(async () => "x", { maxRollouts: 1 });
      const production = flywheel({ agentId: "b", logger: quiet }, testEnv({
        PERCEPTEYE_API_KEY: "pefw_test",
        PERCEPTEYE_CONTROL_PLANE_URL: `${cp.base}/api/flywheel/v1`,
      }));
      await production.plugin.capture.started;
      const byMode = Object.fromEntries(cp.seen.agents.map((a) => [a.agent_id, a]));
      // The framework reaches the control plane in the agent's DESCRIPTION
      // once the model input is observed (adapters.test.js); at
      // registration, with nothing observed, the description is honestly
      // null -- and the entry point says which integration this is.
      assert.equal(byMode.a.entrypoint, "agent-flywheel-node:flywheel");
      assert.equal(byMode.b.entrypoint, "agent-flywheel-node:flywheel");
      assert.equal(byMode.a.discovered_agent, null);
      await production.close();
    } finally {
      await cp.close();
    }
  });

  it("aborts t.signal when the control plane revokes the lease, and reports nothing for it", async () => {
    const short = (base) => ({ ...rollout("r10", "a")(base), lease_expires_ts: Date.now() / 1000 + 3 });
    const cp = await fakeControlPlane({ rollouts: [short], revoked: ["r10"] });
    try {
      const fw = flywheel({ agentId: "a", logger: quiet }, trainingEnv(cp.base));
      let aborted = false;
      await fw.serve(async (t) => {
        aborted = await new Promise((resolve) => {
          if (t.signal.aborted) { resolve(true); return; }
          const timer = setTimeout(() => resolve(false), 8_000);
          t.signal.addEventListener("abort", () => { clearTimeout(timer); resolve(true); });
        });
        return "too late";
      }, { maxRollouts: 1 });
      assert.equal(aborted, true, "the run was told to stop");
      assert.equal(cp.seen.reports.length, 0, "a revoked rollout's result is not reported");
    } finally {
      await cp.close();
    }
  });

  it("exports the blocked-tool error the adapters throw", () => {
    assert.equal(new ToolCallBlocked("revoked").name, "ToolCallBlocked");
  });
});
