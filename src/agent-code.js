// The agent's OWN code, digested: what a measurement of it is a measurement of.
//
// Mission Control keys a paid measurement on what the agent IS. Its prompt,
// tools and model come from its description (discovered_agent); what that
// cannot see is the orchestration code around them. The execution digest
// (execution-identity.js) covers that code only together with the SDK
// release, so the same agent served by a bug-fix SDK looked like another one
// (tau3 de45f949, 2026-12-04).
//
// agentCodeSha256() hashes the agent's entrypoint module tree and nothing
// else, exactly as the Python SDK's agent_code.py does (the same value for
// the same tree; test/agent-code.test.js pins the shared golden):
//
// * the ROOT is the project holding the entrypoint: the nearest directory,
//   from the entrypoint's file up, that carries a project marker
//   (PROJECT_MARKERS), or the installed package directory when the
//   entrypoint lives in node_modules / site-packages;
// * the FILES are its source code and prompt templates (CODE_SUFFIXES). Data,
//   configuration and dependency manifests stay out (a manifest pins the SDK
//   release), and so does every directory of installed code, environments,
//   caches and the SDK's own package (PRUNED_DIRS);
// * the digest is the sha256 of {"files": [[relative path, sha256 of its
//   bytes], ...], "schema"}, sorted, compact JSON.
//
// The entrypoint is PERCEPTEYE_AGENT_CODE_ENTRY when set, else the program
// this process runs (process.argv[1]). null when it cannot be found or the
// tree is beyond MAX_FILES / MAX_BYTES: no digest is sent, and Mission
// Control keys the agent by its description alone, as before.
//
// THE ROOT IS SAID, AND CAN BE PINNED. When the agent lives in a subdirectory
// of a repository with no marker of its own (the usual layout), the nearest
// marker is the repository's .git: its tests and data scripts are digested as
// the agent's code, and editing one is another agent. agentCode() returns the
// root it digested, how many files and how the root was decided, and
// registration logs that in one line (agentCodeLine). The customer pins the
// root with the `agentCodeRoot` setting or PERCEPTEYE_AGENT_CODE_ROOT (ROOT_ENV,
// the Python SDK's name for the same pin); a pinned root that is not there is
// refused at startup (pinnedCodeRoot), never replaced by a guess.

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { ConfigurationError } from "./errors.js";

export const SCHEMA = "percepteye.agent_code/v1";
export const PROJECT_MARKERS = ["pyproject.toml", "setup.py", "setup.cfg", "package.json", ".git"];
export const CODE_SUFFIXES = new Set([
  ".py", ".js", ".mjs", ".cjs", ".ts", ".mts", ".cts", ".tsx", ".jsx",
  ".j2", ".jinja", ".jinja2", ".prompt",
]);
export const PRUNED_DIRS = new Set([
  "__pycache__", "node_modules", "site-packages", "dist-packages", "venv",
  "env", "build", "dist", "agent_flywheel", "agent-flywheel",
]);
const INSTALLED = new Set(["site-packages", "dist-packages", "node_modules"]);
export const MAX_FILES = 20_000;
export const MAX_BYTES = 256 * 1024 * 1024;
/** The environment's pin of the agent's code root. One name in both SDKs. */
export const ROOT_ENV = "PERCEPTEYE_AGENT_CODE_ROOT";
/** What a root pinned through the plugin's own setting is decided by. */
export const ROOT_SETTING = "agentCodeRoot";

const SDK_DIR = dirname(dirname(fileURLToPath(import.meta.url)));

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

function real(p) {
  try { return realpathSync(p); } catch { return resolve(p); }
}

/** The file the agent's entrypoint is, or null. */
export function entrypointFile(env = process.env, argv = process.argv) {
  const named = env.PERCEPTEYE_AGENT_CODE_ENTRY || argv[1];
  if (!named) return null;
  try {
    return statSync(named).isFile() ? real(named) : null;
  } catch {
    return null;
  }
}

/** The tree the agent's code is (or, for a single installed module, the file). */
export function projectRoot(file) {
  return projectRootAndHow(file).root;
}

/** projectRoot, and the rule that found it, in words. */
function projectRootAndHow(file) {
  const here = dirname(real(file));
  if (INSTALLED.has(basename(here))) return { root: real(file), how: "an installed module" };
  let d = here;
  for (;;) {
    if (INSTALLED.has(basename(dirname(d)))) return { root: d, how: "an installed package" };
    const found = PROJECT_MARKERS.find((m) => existsSync(join(d, m)));
    if (found) {
      return { root: d, how: `the nearest directory above the entrypoint holding ${found}` };
    }
    const up = dirname(d);
    if (up === d) {
      return { root: here, how: "the entrypoint's directory: no project marker above it" };
    }
    d = up;
  }
}

function digestOf(files) {
  // Python's json.dumps(sort_keys=True, separators=(",", ":")): keys sorted
  // ("files" < "schema"), no spaces; paths and hex digests are plain ASCII.
  return sha256(JSON.stringify({ files, schema: SCHEMA }));
}

function pruned(dir, excluded) {
  const name = basename(dir);
  return PRUNED_DIRS.has(name) || name.startsWith(".") ||
    existsSync(join(dir, "pyvenv.cfg")) || excluded.has(real(dir));
}

const byPath = (a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));

/** THE digest of root's code, or null beyond the bounds or with no code. */
export function digestTree(root, { exclude = [] } = {}) {
  return digestWithCount(root, { exclude }).sha256;
}

/** digestTree, with the files it hashed and why there is no digest. */
function digestWithCount(root, { exclude = [] } = {}) {
  root = real(root);
  if (statSync(root).isFile()) {
    return { sha256: digestOf([[basename(root), sha256(readFileSync(root))]]), files: 1, reason: null };
  }
  const excluded = new Set([...exclude.map(real), real(SDK_DIR)]);
  const files = [];
  let total = 0;
  let over = null;
  const walk = (dir) => {
    const entries = readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      const path = join(dir, e.name);
      if (e.isDirectory()) {
        if (!pruned(path, excluded) && walk(path) === null) return null;
      } else if (e.isFile() && CODE_SUFFIXES.has(extname(e.name))) {
        const data = readFileSync(path);
        total += data.length;
        files.push([relative(root, path).split(sep).join("/"), sha256(data)]);
        if (files.length > MAX_FILES) over = `more than ${MAX_FILES} code files`;
        else if (total > MAX_BYTES) over = `more than ${MAX_BYTES / (1024 * 1024)} MiB of code`;
        if (over) return null;
      }
    }
    return true;
  };
  if (walk(root) === null) return { sha256: null, files: files.length, reason: over };
  if (files.length === 0) return { sha256: null, files: 0, reason: "no code file under it" };
  files.sort(byPath);
  return { sha256: digestOf(files), files: files.length, reason: null };
}

/**
 * The root the customer pinned, and what pinned it: `setting` (the plugin's
 * `agentCodeRoot`), else ROOT_ENV; null when neither names one. A relative
 * path is read from the working directory. A pinned root that is not there
 * THROWS a ConfigurationError naming it: the customer said which code is the
 * agent, and a digest of some other tree -- or none -- would be a different
 * statement. The Python SDK's `pinned_code_root`.
 */
export function pinnedCodeRoot(setting, env = process.env) {
  let named = typeof setting === "string" && setting.trim() ? setting.trim() : null;
  let by = ROOT_SETTING;
  if (named === null) {
    const fromEnv = env?.[ROOT_ENV];
    named = typeof fromEnv === "string" && fromEnv.trim() ? fromEnv.trim() : null;
    by = ROOT_ENV;
  }
  if (named === null) return null;
  const path = resolve(named);
  if (!existsSync(path)) {
    throw new ConfigurationError(
      `${by} names ${path}, which does not exist: it pins the tree whose code ` +
      `is this agent's (agent_code_sha256). Name the agent's own directory, ` +
      `or unset it to use the nearest project marker.`);
  }
  return { root: real(path), decidedBy: by };
}

/**
 * What the code of the agent this process serves is: `{sha256, root, files,
 * decidedBy, reason}` -- the pinned root when there is one (pinnedCodeRoot),
 * else the project holding the entrypoint. `sha256` is null when no digest
 * could be taken, and `reason` then says why. Never throws.
 */
export function agentCode({
  env = process.env, argv = process.argv, exclude = [], pinned = null,
} = {}) {
  let root;
  let decidedBy;
  if (pinned) {
    ({ root, decidedBy } = pinned);
  } else {
    let file = null;
    try { file = entrypointFile(env, argv); } catch { file = null; }
    if (!file) {
      return {
        sha256: null, root: null, files: 0, decidedBy: "no entrypoint file",
        reason: "the entrypoint's source file cannot be found",
      };
    }
    try {
      ({ root, how: decidedBy } = projectRootAndHow(file));
    } catch (err) {
      return { sha256: null, root: null, files: 0, decidedBy: "no root", reason: String(err?.message ?? err) };
    }
  }
  try {
    const { sha256: digest, files, reason } = digestWithCount(root, { exclude });
    return { sha256: digest, root, files, decidedBy, reason };
  } catch (err) {
    return { sha256: null, root, files: 0, decidedBy, reason: `unreadable: ${err?.message ?? err}` };
  }
}

/** The one line registration logs about the agent's code. */
export function agentCodeLine(code) {
  const pinned = code.decidedBy === ROOT_SETTING || code.decidedBy === ROOT_ENV;
  const pin = pinned ? "" : ` Pin it with ${ROOT_SETTING} or ${ROOT_ENV}.`;
  if (!code.sha256) {
    const where = code.root ? ` under ${code.root}` : "";
    return `agent code: no digest sent${where} (${code.reason}); measurements ` +
      `of this agent are keyed by its description alone.${pin}`;
  }
  return `agent code: ${code.files} file(s) under ${code.root} (${code.decidedBy}), ` +
    `digested as agent_code_sha256 ${code.sha256.slice(0, 12)}.${pin}`;
}

/**
 * The digest of the code of the agent this process serves, or null: the
 * `sha256` of agentCode, under the environment's pin (ROOT_ENV) when it names
 * one. Never throws.
 */
export function agentCodeSha256({ env = process.env, argv = process.argv, exclude = [] } = {}) {
  let pinned;
  try { pinned = pinnedCodeRoot(null, env); } catch { return null; }
  return agentCode({ env, argv, exclude, pinned }).sha256;
}
