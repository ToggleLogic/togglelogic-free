// CI guard (2.6.0): the quality workflow runs on release branches, release tags
// and pull requests only, keeps the host-compat matrix, and asks for at most one
// hosted macOS runner per run; macOS and Windows report but do not block (an
// unacquired hosted macOS runner is cancelled). macOS gates releases locally.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workflow = fs.readFileSync(path.join(root, ".github/workflows/quality.yml"), "utf8").replace(/\r\n/g, "\n");

function section(text, start, nextKey) {
  const from = text.indexOf(start);
  assert.notEqual(from, -1, `${start} present`);
  const to = nextKey ? text.indexOf(nextKey, from + start.length) : -1;
  return text.slice(from, to === -1 ? undefined : to);
}

test("push runs only for main, release/** branches and v* tags; pull requests still run", () => {
  const on = section(workflow, "\non:\n", "\njobs:\n");
  assert.match(on, /\n  push:\n    branches: \[main, "release\/\*\*"\]\n    tags: \["v\*"\]\n/);
  assert.match(on, /\n  pull_request:\n/);
  assert.doesNotMatch(on, /skill/);
});

test("test matrix asks for one macOS job and keeps ubuntu on node 24 and 26", () => {
  const job = section(workflow, "\n  test:\n", "\n  host-compat:\n");
  const entries = [...job.matchAll(/- \{ os: ([\w-]+), node: "(\d+)" \}/g)].map((m) => `${m[1]}/${m[2]}`);
  assert.deepEqual(entries, ["ubuntu-latest/24", "ubuntu-latest/26", "macos-latest/26", "windows-latest/24"]);
  assert.equal(entries.filter((e) => e.startsWith("macos-")).length, 1);
  assert.match(job, /continue-on-error: \$\{\{ matrix\.os == 'windows-latest' \|\| matrix\.os == 'macos-latest' \}\}/);
  assert.match(job, /run: npm run quality/);
});

test("host-compat matrix still covers openclaw 2026.9.9 and 2026.10.2 on node 24 and 26", () => {
  const job = section(workflow, "\n  host-compat:\n");
  assert.match(job, /openclaw: \["2026\.9\.9", "2026\.10\.2"\]/);
  assert.match(job, /node: \["24", "26"\]/);
  assert.match(job, /TOGGLELOGIC_REQUIRE_OPENCLAW: \$\{\{ matrix\.openclaw \}\}/);
});

test("hosted macOS does not block; the release checklist keeps a local macOS quality gate", () => {
  assert.match(workflow, /macOS stays release-gating through the local macOS\n\s*# `npm run quality`/);
  const agents = fs.readFileSync(path.join(root, "AGENTS.md"), "utf8").replace(/\r\n/g, "\n");
  assert.match(agents, /Run it on a local macOS host before tagging: this is the macOS release\n\s*gate/);
});
