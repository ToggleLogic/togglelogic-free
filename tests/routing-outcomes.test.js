/*
 * ToggleLogic (Free Tier) — routing record terminal outcome and typed correlation reason tests (node --test, no deps).
 * (c) 2026 Motherboard, Inc. Source-available under the ToggleLogic Free-Tier
 * License (see LICENSE); all rights reserved.
 * PATENT PENDING.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { mergeRoutingRecords, OUTCOME_KIND, recoverInterruptedRecords, resetRecoveryForTests } from "../src/routing/outcomes.js";
import { createRequestCorrelation } from "../src/routing/request-correlation.js";
import { createInterceptor } from "../src/routing/interceptor.js";
import { createCostObserver } from "../src/usage/cost-observer.js";
import { createLogger } from "../src/observability/logger.js";
import { createAuditLogger } from "../src/audit/audit-logger.js";
import { normalizeConfig } from "../src/config/normalize.js";

const output = { provider: "example", model: "model", usage: { input: 100, output: 10 } };
const pricing = {
  async resolve() { return { provider: "example", priced: true, inputPerM: 1, outputPerM: 2 }; },
  costUsd() { return 0.00012; },
};

// Routing records merged with their outcome line by requestId, as a reader sees them.
const merged = async (f) => mergeRoutingRecords(await f.rows(f.routing)).records;

async function fixture(t, { governedEscalation = null, settleTtlMs = 600_000 } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tl-outcomes-"));
  let clock = 1_800_000_000_000;
  t.after(async () => {
    await observer.flushBalances(); await observer.budgets.flush();
    await Promise.all([routing.flush(), audit.flush(), cost.flush(), observer.events.flush()]);
    await fs.rm(dir, { recursive: true, force: true });
  });
  const config = normalizeConfig({ mode: "passthrough", costVisibility: { events: { path: path.join(dir, "events.jsonl") } } });
  const log = (name) => ({ enabled: true, path: path.join(dir, name), rotateSizeMb: 1 });
  const routing = createLogger(log("routing.jsonl"));
  const audit = createAuditLogger(log("audit.jsonl"));
  const cost = createLogger(log("cost.jsonl"));
  const requestCorrelation = createRequestCorrelation({ now: () => clock, settleTtlMs });
  const route = createInterceptor({ config, logger: routing, audit, version: "test", requestCorrelation,
    seam: { status: () => "unavailable" }, governedEscalation });
  const observer = createCostObserver({ config, requestCorrelation, deps: { pricing, logger: cost } });
  const rows = async (logger) => { await logger.flush(); return (await fs.readFile(logger.path, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map(JSON.parse); };
  const calls = async () => (await rows(cost)).filter((row) => row.kind === "call");
  return { route, observer, routing, cost, rows, calls, requestCorrelation, advance: (ms) => { clock += ms; } };
}

// ---- FIX 1: a priced call always carries the decision that routed it, or a typed reason ----

test("FIX 1: a model call whose turn identity no routing hook ran for is typed routing-hook-not-invoked, never a silent null", async (t) => {
  const f = await fixture(t);
  await f.route({ prompt: "hello" }, { sessionKey: "s", runId: "run-a" });
  // A second run the host never routed (no hook ran for run-b), as on the HQ rows
  // that sat between two routed turns with no decision of their own.
  await f.observer.handler({ ...output, runId: "run-b" }, { sessionKey: "s" });
  const [row] = await f.calls();
  assert.equal(row.requestId, null);
  assert.equal(row.requestIdReason, "routing-hook-not-invoked");
  assert.equal(row.priced, true);
});

test("FIX 1: a decision made for an identity that cannot be found stays the distinct routing-decision-unavailable", () => {
  const c = createRequestCorrelation({ now: () => 1000, ttlMs: 10 });
  let t = 1000; const c2 = createRequestCorrelation({ now: () => t, ttlMs: 10 });
  c2.noteHook({ runId: "r" });
  t += 11; // the hook ran, but the identity has aged out of the store
  c2.noteHook({ runId: "other" });
  assert.equal(c2.lookup({ runId: "never" }).requestIdReason, "routing-hook-not-invoked");
  assert.equal(c.lookup({}).requestIdReason, "turn-identity-unavailable");
  const c3 = createRequestCorrelation({ now: () => 1000 });
  c3.noteHook({ runId: "seen-only" });
  assert.equal(c3.lookup({ runId: "seen-only" }).requestIdReason, "routing-decision-unavailable");
});

test("FIX 1: a preflight carrying the run id is found even when the model hook carries no identity", async (t) => {
  const f = await fixture(t);
  // The preflight and the model hook match on the prompt fingerprint; only the
  // preflight carries runId. The host's output then carries that runId.
  await f.route.preflight({ prompt: "same prompt" }, { sessionKey: "s", runId: "run-p" });
  await f.route({ prompt: "same prompt" }, { sessionKey: "s" });
  await f.observer.handler({ ...output, runId: "run-p" }, { sessionKey: "s" });
  const routing = await merged(f);
  const [row] = await f.calls();
  assert.equal(routing.length, 1);
  assert.equal(row.requestId, routing[0].requestId, "the call carries the decision that routed it");
  assert.equal(row.requestIdReason, undefined);
});

// ---- FIX 2 (rc.5): the record is on disk at decision time; ONE outcome line settles it ----

const raw = (f) => f.rows(f.routing);
const outcomeLines = (lines) => lines.filter((l) => l.kind === OUTCOME_KIND);

test("FIX 2: a decision is written at once as pending, then ONE model_call outcome line, however many outputs follow", async (t) => {
  const f = await fixture(t);
  await f.route({ prompt: "hello" }, { sessionKey: "s", runId: "run-a" });
  const early = await raw(f);
  assert.equal(early.length, 1, "on disk at decision time, not held in memory");
  assert.equal(early[0].outcome, "pending");
  await f.observer.handler({ ...output, runId: "run-a" }, { sessionKey: "s" });
  await f.observer.handler({ ...output, runId: "run-a" }, { sessionKey: "s" });
  const lines = await raw(f);
  assert.equal(lines.length, 2);
  assert.equal(outcomeLines(lines).length, 1);
  assert.equal(outcomeLines(lines)[0].requestId, early[0].requestId);
  assert.equal(outcomeLines(lines)[0].outcome, "model_call");
  assert.equal((await merged(f))[0].outcome, "model_call");
});

test("FIX 2: a consumed decision whose model call never arrives gets one no_model_call outcome line", async (t) => {
  const f = await fixture(t, { settleTtlMs: 1000 });
  await f.route({ prompt: "never called" }, { sessionKey: "s", runId: "run-x" });
  f.advance(1001);
  f.requestCorrelation.sweep();
  f.requestCorrelation.sweep();
  const lines = await raw(f);
  assert.equal(outcomeLines(lines).length, 1, "one outcome line");
  assert.equal(outcomeLines(lines)[0].outcome, "no_model_call");
});

test("FIX 2: a late model call after the outcome line does not write a second outcome line", async (t) => {
  const f = await fixture(t, { settleTtlMs: 1000 });
  await f.route({ prompt: "late" }, { sessionKey: "s", runId: "run-l" });
  f.advance(1001); f.requestCorrelation.sweep();
  await f.observer.handler({ ...output, runId: "run-l" }, { sessionKey: "s" });
  const lines = await raw(f);
  assert.equal(outcomeLines(lines).length, 1);
  assert.equal(outcomeLines(lines)[0].outcome, "no_model_call");
});

test("FIX 2: a held preflight that expires gets one no_model_call outcome line flagged unconsumed", async (t) => {
  const f = await fixture(t);
  await f.route.preflight({ prompt: "p" }, { sessionKey: "s" });
  const realNow = Date.now; Date.now = () => realNow() + 61_000;
  try { await f.route.preflight({ prompt: "q" }, { sessionKey: "s2" }); } finally { Date.now = realNow; }
  const { records } = mergeRoutingRecords(await raw(f));
  assert.equal(records.length, 2);
  const first = records.find((r) => r.unconsumed);
  assert.equal(first.outcome, "no_model_call");
  assert.equal(records.find((r) => !r.unconsumed).outcome, "pending");
});

test("FIX 2: a replaced held preflight gets one superseded outcome line naming the replacement", async (t) => {
  const f = await fixture(t);
  const ctx = { sessionKey: "s" };
  await f.route.preflight({ prompt: "p" }, ctx);
  await f.route.preflight({ prompt: "p2" }, ctx);
  const lines = await raw(f);
  assert.equal(outcomeLines(lines).length, 1);
  const { records } = mergeRoutingRecords(lines);
  const old = records.find((r) => r.superseded);
  assert.equal(old.outcome, "superseded");
  assert.equal(old.supersededBy, records.find((r) => !r.superseded).requestId);
});

test("FIX 2: the 2026-11-27 case — a parent decision consumed by its model hook whose call was replaced, then a fresh child decision", async (t) => {
  const f = await fixture(t, { settleTtlMs: 1000 });
  const parent = { sessionKey: "agent:main:chat", runId: "run-parent" };
  await f.route.preflight({ prompt: "1" }, parent);
  await f.route({ prompt: "1" }, parent);            // consumes the preflight; the host then replaces the call
  const child = { sessionKey: "agent:main:chat:skill:abc", runId: "run-child" };
  await f.route({ prompt: "task" }, child);          // the replacement child run makes its own decision
  await f.observer.handler({ ...output, runId: "run-child" }, { sessionKey: child.sessionKey });
  f.advance(1001); f.requestCorrelation.sweep();
  const routing = await merged(f);
  const calls = await f.calls();
  assert.equal(routing.length, 2);
  assert.equal(calls.length, 1);
  const withCost = routing.filter((r) => r.requestId === calls[0].requestId);
  const without = routing.filter((r) => r.requestId !== calls[0].requestId);
  assert.equal(withCost[0].outcome, "model_call");
  assert.equal(without[0].outcome, "no_model_call", "the parent record has an explicit terminal state, not a silent orphan");
});

test("FIX 2: a decision handled without a model (owner approval invitation) gets a handled_without_model outcome line", async (t) => {
  const governedEscalation = { beforeRouting: () => null, afterRouting: async () => null, pendingInvitation: () => "approve?" };
  const f = await fixture(t, { governedEscalation });
  const res = await f.route.preflight({ prompt: "p" }, { sessionKey: "s", runId: "r" });
  assert.equal(res.handled, true);
  const lines = await raw(f);
  assert.equal(outcomeLines(lines).length, 1);
  assert.equal((await merged(f))[0].outcome, "handled_without_model");
});

test("FIX 2: one outcome line per requestId across every outcome path", async (t) => {
  const f = await fixture(t, { settleTtlMs: 1000 });
  await f.route({ prompt: "a" }, { sessionKey: "s", runId: "r1" });
  await f.route({ prompt: "b" }, { sessionKey: "s2", runId: "r2" });
  await f.route.preflight({ prompt: "c" }, { sessionKey: "s3" });
  await f.route.preflight({ prompt: "c2" }, { sessionKey: "s3" });
  await f.observer.handler({ ...output, runId: "r1" }, { sessionKey: "s" });
  f.advance(1001); f.requestCorrelation.sweep(); f.requestCorrelation.flush(); f.requestCorrelation.flush();
  const result = mergeRoutingRecords(await raw(f));
  assert.equal(result.duplicateOutcomes, 0);
  assert.equal(result.orphanOutcomes, 0);
  const ids = outcomeLines(await raw(f)).map((l) => l.requestId);
  assert.equal(new Set(ids).size, ids.length);
});

test("FIX 2: flush settles every tracked decision once; pending is never left in memory", async (t) => {
  const f = await fixture(t);
  await f.route({ prompt: "a" }, { sessionKey: "s", runId: "r1" });
  await f.route({ prompt: "b" }, { sessionKey: "s2", runId: "r2" });
  assert.equal(f.requestCorrelation.pendingCount(), 2);
  assert.equal((await raw(f)).length, 2, "both records are already on disk");
  f.requestCorrelation.flush();
  f.requestCorrelation.flush();
  const { records, duplicateOutcomes } = mergeRoutingRecords(await raw(f));
  assert.equal(records.length, 2);
  assert.equal(duplicateOutcomes, 0);
  for (const r of records) assert.equal(r.outcome, "unsettled_at_flush");
  assert.equal(f.requestCorrelation.pendingCount(), 0);
});

// ---- rc.5: restart recovery ----

test("restart: a record still pending from a previous process gets one interrupted_by_restart outcome line", async (t) => {
  resetRecoveryForTests();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tl-restart-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const logger = createLogger({ enabled: true, path: path.join(dir, "routing.jsonl"), rotateSizeMb: 1 });
  const old = Date.parse("2026-11-28T10:00:00Z");
  const rec = (id, extra = {}) => ({ requestId: id, timestamp: new Date(old).toISOString(), pluginVersion: "2.4.0-rc.5", selectionReason: "passthrough", ...extra });
  await logger.write(rec("tl-pending", { outcome: "pending" }));
  await logger.write(rec("tl-settled", { outcome: "pending" }));
  await logger.write({ kind: OUTCOME_KIND, requestId: "tl-settled", timestamp: new Date(old + 5).toISOString(), outcome: "model_call" });
  await logger.write(rec("tl-inline", { outcome: "handled_without_model" }));
  await logger.write(rec("tl-legacy"));                                              // rc.2-style record, no outcome field
  await logger.write(rec("tl-this-process", { outcome: "pending", timestamp: new Date(Date.now() + 60_000).toISOString() }));
  await logger.flush();
  const first = await recoverInterruptedRecords({ logger, version: "2.4.0-rc.5" });
  assert.equal(first.written, 1);
  const second = await recoverInterruptedRecords({ logger });
  assert.equal(second.written, 0, "recovered once per process");
  const lines = (await fs.readFile(logger.path, "utf8")).trim().split("\n").map(JSON.parse);
  const outs = outcomeLines(lines).filter((l) => l.outcome === "interrupted_by_restart");
  assert.equal(outs.length, 1);
  assert.equal(outs[0].requestId, "tl-pending");
  const { records, duplicateOutcomes } = mergeRoutingRecords(lines);
  assert.equal(duplicateOutcomes, 0);
  assert.equal(records.find((r) => r.requestId === "tl-pending").outcome, "interrupted_by_restart");
  assert.equal(records.find((r) => r.requestId === "tl-settled").outcome, "model_call");
  assert.equal(records.find((r) => r.requestId === "tl-this-process").outcome, "pending", "a record newer than the process start is not touched");
});

// ---- rc.5: readers merge record + outcome line ----

test("readers: merge applies the first outcome line, counts a repeat, and counts an orphan", () => {
  const lines = [
    { requestId: "a", selectionReason: "passthrough", outcome: "pending" },
    { kind: OUTCOME_KIND, requestId: "a", timestamp: "t1", outcome: "model_call" },
    { kind: OUTCOME_KIND, requestId: "a", timestamp: "t2", outcome: "no_model_call" },
    { kind: OUTCOME_KIND, requestId: "zzz", timestamp: "t3", outcome: "model_call" },
  ];
  const r = mergeRoutingRecords(lines);
  assert.equal(r.records.length, 1);
  assert.equal(r.records[0].outcome, "model_call");
  assert.equal(r.duplicateOutcomes, 1);
  assert.equal(r.orphanOutcomes, 1);
  assert.equal(r.outcomeLines, 3);
});

test("readers: decision replay skips outcome lines instead of counting them unparseable", async () => {
  const { replayRecords } = await import("../src/core/replay.js");
  const policy = normalizeConfig({ mode: "passthrough" });
  const lines = [
    JSON.stringify({ requestId: "a", selectionReason: "passthrough", selectedProvider: null, selectedModel: null, outcome: "pending" }),
    JSON.stringify({ kind: OUTCOME_KIND, requestId: "a", timestamp: "t", outcome: "model_call" }),
  ];
  const report = await replayRecords(lines, policy);
  assert.equal(report.unparseable, 0);
  assert.equal(report.total, 1);
  assert.equal(report.outcomeLines, 1);
});
