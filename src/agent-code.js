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

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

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
  const here = dirname(real(file));
  if (INSTALLED.has(basename(here))) return real(file);
  let d = here;
  for (;;) {
    if (INSTALLED.has(basename(dirname(d)))) return d;
    if (PROJECT_MARKERS.some((m) => existsSync(join(d, m)))) return d;
    const up = dirname(d);
    if (up === d) return here;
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
  root = real(root);
  if (statSync(root).isFile()) {
    return digestOf([[basename(root), sha256(readFileSync(root))]]);
  }
  const excluded = new Set([...exclude.map(real), real(SDK_DIR)]);
  const files = [];
  let total = 0;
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
        if (files.length > MAX_FILES || total > MAX_BYTES) return null;
      }
    }
    return true;
  };
  if (walk(root) === null || files.length === 0) return null;
  files.sort(byPath);
  return digestOf(files);
}

/** The digest of the code of the agent this process serves, or null. Never throws. */
export function agentCodeSha256({ env = process.env, argv = process.argv, exclude = [] } = {}) {
  try {
    const file = entrypointFile(env, argv);
    return file ? digestTree(projectRoot(file), { exclude }) : null;
  } catch {
    return null;
  }
}
