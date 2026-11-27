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
  const routing = await f.rows(f.routing);
  const [row] = await f.calls();
  assert.equal(routing.length, 1);
  assert.equal(row.requestId, routing[0].requestId, "the call carries the decision that routed it");
  assert.equal(row.requestIdReason, undefined);
});

// ---- FIX 2: every routing record ends with ONE terminal outcome ----

test("FIX 2: a decision whose model call arrives is written once with outcome model_call, however many outputs follow", async (t) => {
  const f = await fixture(t);
  await f.route({ prompt: "hello" }, { sessionKey: "s", runId: "run-a" });
  assert.equal((await f.rows(f.routing)).length, 0, "held until its model call settles it");
  await f.observer.handler({ ...output, runId: "run-a" }, { sessionKey: "s" });
  await f.observer.handler({ ...output, runId: "run-a" }, { sessionKey: "s" });
  const routing = await f.rows(f.routing);
  assert.equal(routing.length, 1);
  assert.equal(routing[0].outcome, "model_call");
});

test("FIX 2: a consumed decision whose model call never arrives ends once with outcome no_model_call", async (t) => {
  const f = await fixture(t, { settleTtlMs: 1000 });
  await f.route({ prompt: "never called" }, { sessionKey: "s", runId: "run-x" });
  f.advance(1001);
  f.requestCorrelation.sweep();
  f.requestCorrelation.sweep();
  const routing = await f.rows(f.routing);
  assert.equal(routing.length, 1, "written once");
  assert.equal(routing[0].outcome, "no_model_call");
});

test("FIX 2: a late model call after the record ended does not write a second record", async (t) => {
  const f = await fixture(t, { settleTtlMs: 1000 });
  await f.route({ prompt: "late" }, { sessionKey: "s", runId: "run-l" });
  f.advance(1001); f.requestCorrelation.sweep();
  await f.observer.handler({ ...output, runId: "run-l" }, { sessionKey: "s" });
  const routing = await f.rows(f.routing);
  assert.equal(routing.length, 1);
  assert.equal(routing[0].outcome, "no_model_call");
});

test("FIX 2: a held preflight that expires is unconsumed with outcome no_model_call, written once", async (t) => {
  const f = await fixture(t);
  await f.route.preflight({ prompt: "p" }, { sessionKey: "s" });
  const realNow = Date.now; Date.now = () => realNow() + 61_000;
  try { await f.route.preflight({ prompt: "q" }, { sessionKey: "s2" }); } finally { Date.now = realNow; }
  const routing = await f.rows(f.routing);
  assert.equal(routing.length, 1);
  assert.equal(routing[0].unconsumed, true);
  assert.equal(routing[0].outcome, "no_model_call");
});

test("FIX 2: a replaced held preflight is superseded with outcome superseded", async (t) => {
  const f = await fixture(t);
  const ctx = { sessionKey: "s" };
  await f.route.preflight({ prompt: "p" }, ctx);
  await f.route.preflight({ prompt: "p2" }, ctx);
  const routing = await f.rows(f.routing);
  assert.equal(routing.length, 1);
  assert.equal(routing[0].superseded, true);
  assert.equal(routing[0].outcome, "superseded");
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
  const routing = await f.rows(f.routing);
  const calls = await f.calls();
  assert.equal(routing.length, 2);
  assert.equal(calls.length, 1);
  const withCost = routing.filter((r) => r.requestId === calls[0].requestId);
  const without = routing.filter((r) => r.requestId !== calls[0].requestId);
  assert.equal(withCost.length, 1);
  assert.equal(withCost[0].outcome, "model_call");
  assert.equal(without.length, 1);
  assert.equal(without[0].outcome, "no_model_call", "the parent record has an explicit terminal state, not a silent orphan");
});

test("FIX 2: a decision handled without a model (owner approval invitation) is outcome handled_without_model", async (t) => {
  const governedEscalation = { beforeRouting: () => null, afterRouting: async () => null, pendingInvitation: () => "approve?" };
  const f = await fixture(t, { governedEscalation });
  const res = await f.route.preflight({ prompt: "p" }, { sessionKey: "s", runId: "r" });
  assert.equal(res.handled, true);
  const routing = await f.rows(f.routing);
  assert.equal(routing.length, 1);
  assert.equal(routing[0].outcome, "handled_without_model");
});

test("FIX 2: flush writes every held record once with an explicit outcome", async (t) => {
  const f = await fixture(t);
  await f.route({ prompt: "a" }, { sessionKey: "s", runId: "r1" });
  await f.route({ prompt: "b" }, { sessionKey: "s2", runId: "r2" });
  assert.equal(f.requestCorrelation.pendingCount(), 2);
  f.requestCorrelation.flush();
  f.requestCorrelation.flush();
  const routing = await f.rows(f.routing);
  assert.equal(routing.length, 2);
  for (const r of routing) assert.equal(r.outcome, "unsettled_at_flush");
  assert.equal(f.requestCorrelation.pendingCount(), 0);
});
