/**
 * The rollout's gateway, reached through a local relay that rides out a
 * control-plane restart. The Python SDK's `gateway_relay`, in unison.
 *
 * Every model call a rollout makes goes to Mission Control's per-rollout
 * gateway (`rollout.llmUrl`). When Mission Control restarts -- a deploy --
 * the gateway is gone for seconds, every call in flight or made in that
 * window fails (the edge answers 502), and the episode the agent was in the
 * middle of is lost for nothing it did (Mission Control, 2026-12-01: 46 episodes at
 * one deploy, a 15-minute episode at the next).
 *
 * So the rollout lane hands the agent a LOCAL address (`relay.addressFor`)
 * and this relay forwards each request to the real gateway, unchanged. It
 * retries ONLY what says Mission Control itself is not there, for at most
 * `RESTART_WINDOW_MS` and never past the rollout's own deadline:
 *
 * - the connection was refused, reset or closed before any response;
 * - a 502 / 503 / 504 that is NOT Mission Control's own JSON answer (the
 *   edge's page while the backend is down). Its own refusals -- a model that
 *   failed, a budget spent -- are relayed as they are.
 *
 * A response that has started is relayed as it streams and never retried.
 * It answers a rollout only while `isLive()` says it is still in flight.
 * Default on; `PERCEPTEYE_GATEWAY_RELAY=0` turns it off; a gateway reached
 * through a proxy (`HTTPS_PROXY` / `HTTP_PROXY`) keeps the direct address.
 */
import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { randomBytes } from "node:crypto";

export const RELAY_ENV = "PERCEPTEYE_GATEWAY_RELAY";
export const RESTART_WINDOW_MS = 180_000;
const FIRST_WAIT_MS = 500;
const MAX_WAIT_MS = 10_000;
const CONNECT_TIMEOUT_MS = 10_000;
const RETRY_STATUSES = new Set([502, 503, 504]);
const HOP_BY_HOP = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailers", "transfer-encoding", "upgrade", "host",
]);

/** Whether rollouts reach the gateway through the relay (default on). */
export function relayEnabled(env = process.env) {
  const raw = String(env?.[RELAY_ENV] ?? "1").trim().toLowerCase();
  return !["0", "false", "off", "no"].includes(raw);
}

function proxied(url, env) {
  const scheme = new URL(url).protocol === "https:" ? "HTTPS_PROXY" : "HTTP_PROXY";
  return Boolean(env?.[scheme] || env?.[scheme.toLowerCase()]);
}

/** Whether a response says Mission Control itself is not there. */
export function missionControlAbsent(status, body, contentType) {
  if (!RETRY_STATUSES.has(status)) return false;
  if (!String(contentType ?? "").toLowerCase().includes("json")) return true;
  try { JSON.parse(body.length ? body.toString("utf8") : "null"); } catch { return true; }
  return false;
}

/**
 * One local relay: `/r/<token>/<path>` -> the routed gateway's `<path>`.
 * `start()` binds it; `addressFor(rollout, isLive)` routes one rollout.
 */
export function createGatewayRelay({
  restartWindowMs = RESTART_WINDOW_MS, env = process.env,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = () => Date.now(),
} = {}) {
  const routes = new Map();     // token -> { upstream, deadlineMs, isLive }
  const byRollout = new WeakMap();
  let server = null;
  let base = null;

  async function start() {
    if (server) return base;
    server = createServer((req, res) => { relay(req, res).catch(() => {
      try { res.destroy(); } catch { /* */ }
    }); });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    server.unref();
    base = `http://127.0.0.1:${server.address().port}`;
    return base;
  }

  /** The address `rollout` reaches its gateway by: the relay's, while the
   *  relay runs and `isLive()`; its own when off, unstarted or proxied. */
  function addressFor(rollout, isLive = () => true) {
    const upstream = rollout?.llmUrl;
    if (!upstream || !base || !relayEnabled(env) || proxied(upstream, env)) return upstream;
    const known = byRollout.get(rollout);
    if (known) return known;
    for (const [token, r] of routes) if (!r.isLive()) routes.delete(token);
    const token = randomBytes(16).toString("base64url");
    const deadlineMs = Number.isFinite(rollout?.deadlineTs) ? rollout.deadlineTs * 1000 : null;
    routes.set(token, { upstream: upstream.replace(/\/+$/, ""), deadlineMs, isLive });
    const url = `${base}/r/${token}`;
    byRollout.set(rollout, url);
    return url;
  }

  function lookup(token) {
    const r = routes.get(token);
    if (!r) return null;
    if (!r.isLive()) { routes.delete(token); return null; }
    return r;
  }

  async function readBody(req) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    return Buffer.concat(chunks);
  }

  function forward(target, method, headers, body, signal) {
    return new Promise((resolve, reject) => {
      const send = target.protocol === "https:" ? httpsRequest : httpRequest;
      const req = send(target, { method, headers, timeout: CONNECT_TIMEOUT_MS, signal },
        resolve);
      req.on("socket", (s) => s.once("connect", () => req.setTimeout(0)));
      req.on("timeout", () => req.destroy(new Error("connect timed out")));
      req.on("error", reject);
      req.end(body.length ? body : undefined);
    });
  }

  async function relay(req, res) {
    const url = new URL(req.url, "http://relay");
    const [, r, token, ...rest] = url.pathname.split("/");
    const route = r === "r" ? lookup(token) : null;
    const body = await readBody(req);
    if (!route) {
      return answer(res, 404, { error: "relay_route_unknown",
        detail: "no rollout is routed at this address" });
    }
    const target = new URL(`${route.upstream}/${rest.join("/")}${url.search}`);
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (!HOP_BY_HOP.has(k.toLowerCase())) headers[k] = v;
    }
    headers.host = target.host;
    if (body.length) headers["content-length"] = String(body.length);
    // AN AGENT THAT HANGS UP ends the call. The relay waits on the gateway
    // without a timeout (a generation takes as long as it takes), so a call
    // the gateway never answers, whose agent had already given up on it,
    // held the agent's socket and the gateway's for the life of the process:
    // a descriptor leak, one hung call at a time, until every new episode
    // failed with EMFILE (tau3-po-agent, 2026-12-04: 1,013 of 1,024).
    const gone = new AbortController();
    res.once("close", () => { if (!res.writableFinished) gone.abort(); });
    let giveUpAt = now() + restartWindowMs;
    if (route.deadlineMs !== null) giveUpAt = Math.min(giveUpAt, route.deadlineMs);
    let wait = FIRST_WAIT_MS;
    let last = null;
    for (;;) {
      let upstreamRes = null;
      try {
        upstreamRes = await forward(target, req.method, headers, body, gone.signal);
      } catch (err) {
        if (gone.signal.aborted) return;   // the agent hung up: nobody to answer
        last = { status: 502, type: "application/json", data: Buffer.from(JSON.stringify({
          error: "gateway_unreachable",
          detail: `the rollout's gateway did not answer: ${err?.message ?? err}`,
        })) };
      }
      if (upstreamRes) {
        const type = upstreamRes.headers["content-type"] ?? "";
        if (RETRY_STATUSES.has(upstreamRes.statusCode)) {
          let data;
          try { data = await readBody(upstreamRes); } catch (err) {
            if (gone.signal.aborted) return;
            throw err;
          }
          if (!missionControlAbsent(upstreamRes.statusCode, data, type)) {
            return send(res, upstreamRes.statusCode, upstreamRes.headers, data);
          }
          last = { status: upstreamRes.statusCode, type, data };
        } else {
          // Streamed as it arrives: never retried once started.
          const out = {};
          for (const [k, v] of Object.entries(upstreamRes.headers)) {
            if (!HOP_BY_HOP.has(k.toLowerCase())) out[k] = v;
          }
          res.writeHead(upstreamRes.statusCode, out);
          upstreamRes.pipe(res);
          return;
        }
      }
      if (gone.signal.aborted) return;
      if (now() + wait > giveUpAt) {
        return send(res, last.status, { "content-type": last.type }, last.data);
      }
      await sleep(wait);
      wait = Math.min(wait * 2, MAX_WAIT_MS);
    }
  }

  function send(res, status, headers, data) {
    const out = {};
    for (const [k, v] of Object.entries(headers ?? {})) {
      const key = k.toLowerCase();
      if (!HOP_BY_HOP.has(key) && key !== "content-length") out[k] = v;
    }
    out["content-length"] = String(data.length);
    res.writeHead(status, out);
    res.end(data);
  }

  function answer(res, status, payload) {
    send(res, status, { "content-type": "application/json" },
      Buffer.from(JSON.stringify(payload)));
  }

  async function close() {
    if (!server) return;
    await new Promise((r) => server.close(() => r()));
    server = null;
    base = null;
  }

  return { start, addressFor, close, get base() { return base; } };
}
