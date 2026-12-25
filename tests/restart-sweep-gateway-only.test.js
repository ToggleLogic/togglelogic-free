/*
 * ToggleLogic (Free Tier) — restart sweep runs only in the gateway and never marks a live process's decision.
 * (c) 2026 Motherboard, Inc. Source-available under the ToggleLogic Free-Tier
 * License (see LICENSE); all rights reserved.
 * PATENT PENDING.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { recoverInterruptedRecords, resetRecoveryForTests, processAlive } from "../src/routing/outcomes.js";
import { outcomePathFor } from "../src/routing/outcome-path.js";
import { registerCapabilities } from "../src/adapters/openclaw/register.js";
import { normalizeConfig } from "../src/config/normalize.js";
import { createPaths } from "../src/core/paths.js";
import { newDecision } from "../src/routing/decision.js";

// A process id that has exited (the child ran and was reaped).
const DEAD_PID = spawnSync(process.execPath, ["-e", ""]).pid;
const OLD = "2026-01-01T00:00:00.000Z";
const pending = (requestId, extra = {}) => ({ requestId, timestamp: OLD, pluginVersion: "test", selectionReason: "passthrough", outcome: "pending", ...extra });
const readLines = (file) => existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [];

function tempDir(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "tl-sweep-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function settle(check) {
  for (let i = 0; i < 100; i++) { if (check()) return; await new Promise((r) => setTimeout(r, 10)); }
}

test("a decision record names its owning process", () => {
  assert.equal(newDecision({ event: {}, hookContext: {}, mode: "passthrough", version: "t" }).ownerPid, process.pid);
  assert.equal(processAlive(process.pid), true);
  assert.equal(processAlive(DEAD_PID), false);
  assert.equal(processAlive(0), false); assert.equal(processAlive("1"), false);
});

test("sweep: a record owned by a live process is never marked; a dead owner's and a legacy record are", async (t) => {
  resetRecoveryForTests();
  const dir = tempDir(t);
  const routing = path.join(dir, "routing.log");
  writeFileSync(routing, [pending("live", { ownerPid: process.pid }), pending("dead", { ownerPid: DEAD_PID }), pending("legacy")].map((r) => JSON.stringify(r)).join("\n") + "\n");
  const written = [];
  const result = await recoverInterruptedRecords({ logger: { path: routing, write: async (row) => { written.push(row); } } });
  assert.equal(result.written, 2);
  assert.deepEqual(written.map((r) => [r.requestId, r.outcome]).sort(), [["dead", "interrupted_by_restart"], ["legacy", "interrupted_by_restart"]]);
});

function host(dir) {
  const hooks = new Map();
  const api = {
    config: { agents: { defaults: { model: { primary: "acme/fast-1" } } }, plugins: { entries: { togglelogic: { hooks: { allowConversationAccess: true } } } } },
    runtime: { version: "2026.12.14" },
    logger: { warn() {}, info() {}, error() {} },
    on(name, handler) { hooks.set(name, [...(hooks.get(name) ?? []), handler]); },
  };
  const routing = path.join(dir, "routing.log");
  const raw = { mode: "passthrough", features: { routing: { enabled: true } }, logging: { enabled: true, path: routing },
    audit: { path: path.join(dir, "audit.jsonl") }, costVisibility: { events: { path: path.join(dir, "events.jsonl") } },
    routing: { refusalStatePath: path.join(dir, "refusals.json") } };
  const paths = createPaths({ home: dir, stateDir: path.join(dir, ".openclaw") });
  return { api, hooks, routing, start: () => registerCapabilities({ api, config: normalizeConfig(raw), version: "sweep-test", fallbackLogger: api.logger, audit: { emit() {} }, paths }) };
}

test("a command-line process that loads the plugin never runs the sweep (no gateway_start)", async (t) => {
  resetRecoveryForTests();
  const dir = tempDir(t);
  const h = host(dir);
  // The live gateway's in-flight decision, and a record left by a process that died.
  writeFileSync(h.routing, [pending("gateway-in-flight", { ownerPid: process.pid }), pending("from-dead", { ownerPid: DEAD_PID })].map((r) => JSON.stringify(r)).join("\n") + "\n");
  h.start();
  assert.equal(h.hooks.get("gateway_start")?.length, 1, "the sweep is bound to gateway_start");
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(readLines(outcomePathFor(h.routing)), [], "loading the plugin alone writes no interrupted_by_restart line");
});

test("the gateway runs the sweep at gateway_start: the dead owner's record is marked, a live owner's is not", async (t) => {
  resetRecoveryForTests();
  const dir = tempDir(t);
  const h = host(dir);
  writeFileSync(h.routing, [pending("still-live", { ownerPid: process.pid }), pending("from-dead", { ownerPid: DEAD_PID }), pending("legacy")].map((r) => JSON.stringify(r)).join("\n") + "\n");
  h.start();
  for (const handler of h.hooks.get("gateway_start")) handler({ port: 0 }, {});
  const file = outcomePathFor(h.routing);
  await settle(() => readLines(file).length >= 2);
  await new Promise((r) => setTimeout(r, 50));
  const lines = readLines(file);
  assert.deepEqual(lines.map((l) => [l.requestId, l.outcome]).sort(), [["from-dead", "interrupted_by_restart"], ["legacy", "interrupted_by_restart"]]);
  // A plugin replacement inside the same gateway runs gateway_start again: nothing more is written.
  for (const handler of h.hooks.get("gateway_start")) handler({ port: 0 }, {});
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(readLines(file).length, 2);
});
