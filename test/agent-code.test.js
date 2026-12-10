// The agent's own code digest (agent-code.js): its entrypoint module tree,
// never the SDK release, the serving width, installed code or its outputs --
// the same value the Python SDK's agent_code.py computes for the same tree.
import "./support/home.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  agentCode, agentCodeLine, agentCodeSha256, digestTree, pinnedCodeRoot,
  projectRoot,
} from "../src/agent-code.js";

// THE cross-SDK golden: the Python SDK's tests/test_agent_code.py pins the
// same tree to the same value.
const GOLDEN_TREE = {
  "pyproject.toml": "[project]\nname='a'\ndependencies=['agent-flywheel==0.6.4']\n",
  "agent/__init__.py": "",
  "agent/serve.py": "def build():\n    return 1\n",
  "agent/prompts/system.j2": "You are {{ role }}.\n",
  "agent/data.json": "{\"x\": 1}\n",
  "README.md": "# a\n",
};
const GOLDEN = "bb66d4c5aa0eb69e483d68d27ba69af3157322aab08543badef2e2f3eb7eb488";

function tree(files, root = mkdtempSync(join(tmpdir(), "agent-code-"))) {
  for (const [rel, text] of Object.entries(files)) {
    const p = join(root, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, text);
  }
  return root;
}
const digest = (root, opts) =>
  digestTree(projectRoot(join(root, "agent", "serve.py")), opts);

test("the golden tree digests to the value both SDKs share", () => {
  assert.equal(digest(tree(GOLDEN_TREE)), GOLDEN);
});

test("the same code is the same digest whatever serves it", () => {
  // Mutations: hash a dependency manifest (it pins the SDK release), or
  // walk installed code / environments / outputs -> red.
  const root = tree(GOLDEN_TREE);
  const before = digest(root);
  tree({
    "pyproject.toml": "[project]\nname='a'\ndependencies=['agent-flywheel==0.6.5']\n",
    "package-lock.json": "{\"agent-flywheel\": \"0.6.5\"}\n",
    ".venv/lib/python3.12/site-packages/agent_flywheel/x.py": "v=2\n",
    "node_modules/@percepteye/agent-flywheel/index.js": "x\n",
    "agent/notes.md": "changed\n", "agent/data.json": "{\"x\": 2}\n",
    "out/episode.js": "written by a run\n",
  }, root);
  assert.equal(digest(root, { exclude: [join(root, "out")] }), before);
});

test("a change to the agent's own code is another digest", () => {
  // Mutation: hash only the entrypoint file, or skip templates -> red.
  const root = tree(GOLDEN_TREE);
  let before = digest(root);
  for (const [rel, text] of [
    ["agent/serve.py", "def build():\n    return 2\n"],
    ["agent/tools/lookup.js", "export const lookup = () => 1;\n"],
    ["agent/prompts/system.j2", "You are {{ role }}!\n"],
  ]) {
    tree({ [rel]: text }, root);
    const after = digest(root);
    assert.ok(after && after !== before, rel);
    before = after;
  }
});

test("the entrypoint is the program this process runs, or the one named", () => {
  const root = tree(GOLDEN_TREE);
  const main = join(root, "agent", "serve.py");
  assert.equal(agentCodeSha256({ env: {}, argv: ["node", main] }), GOLDEN);
  assert.equal(agentCodeSha256({
    env: { PERCEPTEYE_AGENT_CODE_ENTRY: main }, argv: ["node"] }), GOLDEN);
  assert.equal(agentCodeSha256({ env: {}, argv: ["node"] }), null);
});

test("a link is never read as code", () => {
  // One value for one tree in both SDKs. Mutation: follow links -> red.
  const root = tree(GOLDEN_TREE);
  const outside = tree({ "x.py": "print('outside')\n" });
  try {
    symlinkSync(join(outside, "x.py"), join(root, "agent", "linked.py"));
  } catch {
    return; // a platform that refuses links has none to skip
  }
  assert.equal(digest(root), GOLDEN);
});

test("the SDK's own package is never the agent's code", () => {
  // Mutation: drop agent-flywheel / agent_flywheel from PRUNED_DIRS -> red.
  const root = tree({
    ...GOLDEN_TREE,
    "agent_flywheel/__init__.py": "VERSION='0.6.5'\n",
    "agent-flywheel/src/index.js": "export const v = '0.6.5';\n",
  });
  assert.equal(digest(root), GOLDEN);
});

// THE PINNED golden: the agent's own directory of the golden tree, which the
// Python SDK's tests/test_agent_code.py pins to the same value.
const PINNED_GOLDEN = "6df5d7f1f8b0c09e2408adbe32aa8f7b69b3a7654c1a552769364583e38a2059";

test("a pinned root digests only the agent, the same value in both SDKs", () => {
  // Mutation: ignore the pin -> the project root's digest, red.
  const root = tree(GOLDEN_TREE);
  const pinned = pinnedCodeRoot(join(root, "agent"), {});
  assert.equal(pinned.decidedBy, "agentCodeRoot");
  const code = agentCode({ pinned });
  assert.deepEqual([code.sha256, code.files], [PINNED_GOLDEN, 3]);
  tree({ "tests/test_agent.py": "def test_x():\n    pass\n" }, root);
  assert.equal(agentCode({ pinned }).sha256, PINNED_GOLDEN);
  const derived = agentCode({ env: {}, argv: ["node", join(root, "agent", "serve.py")] });
  assert.notEqual(derived.sha256, PINNED_GOLDEN);
  assert.match(derived.decidedBy, /holding pyproject\.toml/);
});

test("the setting wins over the environment, and a relative pin is read from here", () => {
  const root = tree(GOLDEN_TREE);
  const env = { PERCEPTEYE_AGENT_CODE_ROOT: root };
  assert.equal(pinnedCodeRoot(null, env).decidedBy, "PERCEPTEYE_AGENT_CODE_ROOT");
  assert.equal(pinnedCodeRoot(join(root, "agent"), env).decidedBy, "agentCodeRoot");
  assert.equal(pinnedCodeRoot("  ", {}), null);
  // agentCodeSha256 reads the environment's pin.
  assert.equal(agentCodeSha256({
    env: { PERCEPTEYE_AGENT_CODE_ROOT: join(root, "agent") }, argv: ["node"] }), PINNED_GOLDEN);
});

test("no digest is said with its reason", () => {
  const root = tree({ "agent/data.json": "{}\n" });
  const code = agentCode({ pinned: { root: join(root, "agent"), decidedBy: "agentCodeRoot" } });
  assert.equal(code.sha256, null);
  assert.equal(code.reason, "no code file under it");
  assert.match(agentCodeLine(code), /no digest sent under .* \(no code file under it\)/);
  assert.match(agentCodeLine(agentCode({ env: {}, argv: ["node"] })),
    /\(the entrypoint's source file cannot be found\).*Pin it with/);
});
