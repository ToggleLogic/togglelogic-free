// CI guard (2.6.0, 2.7.0): the quality workflow runs on release branches,
// release tags, pull requests and manual dispatch only, and keeps the
// host-compat matrix. Push runs ask for no hosted macOS runner (an unacquired
// one is cancelled and fails the run); pull requests and manual dispatch run
// one non-blocking macOS job. Windows reports but does not block. macOS gates
// releases locally.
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

test("push runs only for main, release/** branches and v* tags; pull requests and manual dispatch still run", () => {
  const on = section(workflow, "\non:\n", "\njobs:\n");
  assert.match(on, /\n  push:\n    branches: \[main, "release\/\*\*"\]\n    tags: \["v\*"\]\n/);
  assert.match(on, /\n  pull_request:\n/);
  assert.match(on, /\n  workflow_dispatch:\n/);
  assert.doesNotMatch(on, /skill/);
});

test("test matrix runs ubuntu on node 24 and 26 and non-blocking Windows, with no macOS", () => {
  const job = section(workflow, "\n  test:\n", "\n  test-macos:\n");
  const entries = [...job.matchAll(/- \{ os: ([\w-]+), node: "(\d+)" \}/g)].map((m) => `${m[1]}/${m[2]}`);
  assert.deepEqual(entries, ["ubuntu-latest/24", "ubuntu-latest/26", "windows-latest/24"]);
  assert.doesNotMatch(job, /macos-/);
  assert.match(job, /continue-on-error: \$\{\{ matrix\.os == 'windows-latest' \}\}/);
  assert.match(job, /run: npm run quality/);
});

test("hosted macOS runs one non-blocking job on pull requests and manual dispatch, never on push", () => {
  const job = section(workflow, "\n  test-macos:\n", "\n  host-compat:\n");
  assert.match(job, /\n    if: github\.event_name != 'push'\n/);
  assert.match(job, /\n    runs-on: macos-latest\n/);
  assert.match(job, /\n    continue-on-error: true\n/);
  assert.match(job, /node-version: "26"/);
  assert.match(job, /run: npm run quality/);
  assert.equal([...workflow.matchAll(/macos-latest/g)].length, 2, "macOS appears only in the test-macos job");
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
