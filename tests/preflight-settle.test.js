/*
 * ToggleLogic (Free Tier) — held preflight decisions are retired by the shared timer (node --test, no deps).
 * (c) 2026 Motherboard, Inc. Source-available under the ToggleLogic Free-Tier
 * License (see LICENSE); all rights reserved.
 * PATENT PENDING.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readRoutingWithOutcomes } from "../src/routing/outcomes.js";
import { createRequestCorrelation } from "../src/routing/request-correlation.js";
import { createInterceptor } from "../src/routing/interceptor.js";
import { createLogger } from "../src/observability/logger.js";
import { createAuditLogger } from "../src/audit/audit-logger.js";
import { normalizeConfig } from "../src/config/normalize.js";
import { startSweepTimer } from "../src/adapters/openclaw/register.js";
import { createCostObserver } from "../src/usage/cost-observer.js";

const output = { provider: "example", model: "model", usage: { input: 100, output: 10 } };
const pricing = {
  async resolve() { return { provider: "example", priced: true, inputPerM: 1, outputPerM: 2 }; },
  costUsd() { return 0.00012; },
};

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tl-settle-"));
  const config = normalizeConfig({ mode: "passthrough", costVisibility: { events: { path: path.join(dir, "events.jsonl") } } });
  const log = (name) => ({ enabled: true, path: path.join(dir, name), rotateSizeMb: 1 });
  const routing = createLogger(log("routing.jsonl"));
  const audit = createAuditLogger(log("audit.jsonl"));
  const cost = createLogger(log("cost.jsonl"));
  // The correlation reads the (patched) clock at call time, like the host's systemClock.
  const requestCorrelation = createRequestCorrelation({ now: () => Date.now() });
  const observer = createCostObserver({ config, requestCorrelation, deps: { pricing, logger: cost } });
  t.after(async () => {
    await observer.flushBalances(); await observer.budgets.flush();
    await Promise.all([routing.flush(), audit.flush(), cost.flush(), observer.events.flush()]);
    await fs.rm(dir, { recursive: true, force: true });
  });
  const route = createInterceptor({ config, logger: routing, audit, version: "test", requestCorrelation,
    seam: { status: () => "unavailable" } });
  const read = async () => { await routing.flush(); await routing.outcomes.flush(); return readRoutingWithOutcomes(routing.path); };
  const records = async () => (await read()).records;
  const costRows = async () => { await cost.flush(); return (await fs.readFile(cost.path, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map(JSON.parse); };
  // The host wiring: one timer runs both sweeps.
  let tick; startSweepTimer([() => requestCorrelation.sweep(), () => route.sweep()], { setIntervalFn: (fn) => { tick = fn; return { unref() {} }; } });
  return { route, records, read, costRows, observer, requestCorrelation, tick: () => tick() };
}

// Every model_call outcome has exactly one cost row with its requestId and every
// cost row's requestId has a model_call outcome; no id has two outcome lines.
async function assertOneToOne(f) {
  const { records, duplicateOutcomes } = await f.read();
  assert.equal(duplicateOutcomes, 0, "never two outcomes for one id");
  const modelCalls = records.filter((r) => r.outcome === "model_call").map((r) => r.requestId).sort();
  const costIds = (await f.costRows()).map((r) => r.requestId).sort();
  assert.deepEqual(costIds, modelCalls);
}

// Move the clock forward for the duration of fn, like the existing expiry test.
async function later(ms, fn) {
  const realNow = Date.now; Date.now = () => realNow() + ms;
  try { return await fn(); } finally { Date.now = realNow; }
}

test("a held preflight with no further traffic gets exactly one no_model_call outcome from the timer", async (t) => {
  const f = await fixture(t);
  await f.route.preflight({ prompt: "p" }, { sessionKey: "s" });
  let tick; const fake = (fn) => { tick = fn; return { unref() {} }; };
  startSweepTimer([() => f.route.sweep()], { setIntervalFn: fake });
  await later(61_000, async () => { tick(); tick(); });
  const rows = await f.records();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].outcome, "no_model_call");
  assert.equal(rows[0].unconsumed, true);
});

test("a later hook does not write a second outcome for the retired preflight", async (t) => {
  const f = await fixture(t);
  await f.route.preflight({ prompt: "p" }, { sessionKey: "s" });
  await later(61_000, async () => { f.route.sweep(); });
  await later(120_000, async () => { await f.route({ prompt: "next" }, { sessionKey: "s2", runId: "r2" }); f.route.sweep(); });
  const rows = await f.records();
  assert.equal(rows.filter((r) => r.unconsumed).length, 1, "exactly one outcome for the retired preflight");
  assert.equal(rows.length, 2, "the later turn has its own decision");
});

test("a consumed preflight is unaffected by the sweep", async (t) => {
  const f = await fixture(t);
  const ctx = { sessionKey: "s", runId: "r1" };
  await f.route.preflight({ prompt: "p" }, ctx);
  await f.route({ prompt: "p" }, ctx);
  await later(300_000, async () => { f.route.sweep(); });
  const rows = await f.records();
  assert.equal(rows.length, 1);
  assert.notEqual(rows[0].outcome, "no_model_call");
  assert.ok(!rows[0].unconsumed);
});

test("the sweep timer is unref'd and a throwing sweeper does not stop the others", () => {
  const timer = startSweepTimer([() => {}]);
  try { assert.equal(timer.hasRef(), false, "the timer must not keep the process alive"); } finally { clearInterval(timer); }
  let unrefCalled = false; let tick; let ran = 0;
  startSweepTimer([() => { throw new Error("boom"); }, () => { ran += 1; }], { setIntervalFn: (fn) => { tick = fn; return { unref() { unrefCalled = true; } }; } });
  tick();
  assert.equal(unrefCalled, true);
  assert.equal(ran, 1);
  assert.equal(startSweepTimer([], { setIntervalFn: () => { throw new Error("no timers"); } }), null);
});

// The sequence seen live on 2.4.1-rc.1: the model hook decided and the host ran a
// long call; the turn's preflight arrived 9.6 s later for the same run; its held
// decision expired with no model hook; the call was billed 117 s after the first
// decision. rc.1 let the expired preflight take the run identity over, so the bill
// joined a record already closed no_model_call and the deciding record was closed
// no_model_call too.
test("long-call replay: a late preflight never takes a long call over; the call settles model_call 1:1 with its cost row", async (t) => {
  const f = await fixture(t);
  const ctx = { sessionKey: "s", runId: "r" };
  await f.route({ prompt: "[context] hello" }, ctx);
  await later(9_600, () => f.route.preflight({ prompt: "hello" }, ctx));
  await later(71_600, async () => { f.tick(); });
  await later(117_000, () => f.observer.handler({ ...output, runId: "r" }, ctx));
  await later(117_000 + 660_000, async () => { f.tick(); });
  const rows = await f.records();
  // 2.6.1: the late preflight of a run whose model hook already decided writes no
  // record (rc.2 and before wrote it, then settled it unconsumed no_model_call).
  assert.equal(rows.length, 1);
  const [first] = rows;
  assert.equal(first.outcome, "model_call", "the decision that routed the long call settles model_call");
  const [bill] = await f.costRows();
  assert.equal(bill.requestId, first.requestId);
  assert.equal(bill.supersededRequestIds, undefined, "the late preflight did not take the identity over");
  await assertOneToOne(f);
});

test("an expired preflight whose long call arrives without a model hook settles model_call, not no_model_call", async (t) => {
  const f = await fixture(t);
  const ctx = { sessionKey: "s", runId: "r2" };
  await f.route.preflight({ prompt: "hello" }, ctx);
  await later(72_000, async () => { f.tick(); });
  assert.equal((await f.records())[0].outcome, "pending", "not pre-settled while its call may still run");
  await later(117_000, () => f.observer.handler({ ...output, runId: "r2" }, ctx));
  await later(117_000 + 660_000, async () => { f.tick(); });
  const rows = await f.records();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].outcome, "model_call");
  assert.ok(!rows[0].unconsumed);
  await assertOneToOne(f);
});

test("an expired preflight that never gets a model call is settled once, when its run's final reply is sent", async (t) => {
  const f = await fixture(t);
  await f.route.preflight({ prompt: "hello" }, { sessionKey: "s", runId: "r3" });
  await later(72_000, async () => { f.tick(); });
  await later(599_000, async () => { f.tick(); });
  assert.equal((await f.records())[0].outcome, "pending");
  await later(660_000, async () => { f.tick(); });
  assert.equal((await f.records())[0].outcome, "pending", "2.5.0-rc.3: its run may still be live, so age alone does not settle it");
  await later(1_200_000, async () => { f.tick(); await f.route({ prompt: "next" }, { sessionKey: "s", runId: "r4" }); f.requestCorrelation.endRun({ kind: "final", runId: "r3" }, {}); f.tick(); });
  assert.equal((await f.records())[0].outcome, "pending", "settled after the run-end grace, not at once");
  await later(1_320_000, async () => { f.tick(); f.tick(); });
  const { records, duplicateOutcomes } = await f.read();
  assert.equal(duplicateOutcomes, 0);
  const settled = records.find((r) => r.requestId && r.unconsumed);
  assert.equal(settled.outcome, "no_model_call");
  assert.equal(records.filter((r) => r.unconsumed).length, 1);
  await assertOneToOne(f);
});
