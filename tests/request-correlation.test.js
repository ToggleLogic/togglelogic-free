/*
 * ToggleLogic (Free Tier) — request-correlation unit tests (node --test, no deps).
 * (c) 2026 Motherboard, Inc. Source-available under the ToggleLogic Free Startup Commercial Use License 2.0.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { mergeRoutingRecords } from "../src/routing/outcomes.js";
import { readRoutingWithOutcomes } from "../src/routing/outcomes.js";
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
const merged = async (f) => { await f.routing.flush(); await f.routing.outcomes.flush(); return (await readRoutingWithOutcomes(f.routing.path)).records; };

async function fixture(t, governedEscalation = null, availability = null) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tl-correlation-"));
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
  const requestCorrelation = createRequestCorrelation();
  const route = createInterceptor({ config, logger: routing, audit, version: "test", requestCorrelation,
    seam: { status: () => "unavailable" }, governedEscalation, availability });
  const observer = createCostObserver({ config, requestCorrelation, deps: { pricing, logger: cost } });
  const rows = async (logger) => { await logger.flush(); return (await fs.readFile(logger.path, "utf8")).trim().split("\n").map(JSON.parse); };
  return { route, observer, routing, audit, cost, rows, requestCorrelation };
}

test("one turn writes the same routing requestId, audit correlationId and cost requestId; a second call of the run gets its own record", async (t) => {
  const f = await fixture(t);
  await f.route({ prompt: "hello" }, { sessionKey: "session", runId: "run-a" });
  // Interleave a second run in the same session; the first run must retain its ID.
  await f.route({ prompt: "other" }, { sessionKey: "session", runId: "run-b" });
  await f.observer.handler({ ...output, runId: "run-a" }, { sessionKey: "session" });
  await f.observer.handler({ ...output, runId: "run-a" }, { sessionKey: "session" });
  const [routing] = await merged(f);
  const audit = await f.rows(f.audit);
  const costs = await f.rows(f.cost);
  assert.ok(routing.requestId);
  assert.equal(audit.filter((row) => row.correlationId === routing.requestId).length, 2);
  assert.equal(costs.length, 2);
  assert.equal(costs[0].requestId, routing.requestId);
  // 2.5.0-rc.3: one routing record and one outcome per model call.
  assert.notEqual(costs[1].requestId, routing.requestId);
  assert.equal(costs[1].duplicateOf, routing.requestId);
  assert.equal(costs[1].requestIdReason, "repeat-model-call");
  const repeat = (await merged(f)).find((r) => r.requestId === costs[1].requestId);
  assert.equal(repeat.duplicateOf, routing.requestId);
  assert.equal(repeat.outcome, "model_call");
});

test("missing identity, unmatched turns and summaries write null with a reason", async (t) => {
  const f = await fixture(t);
  await f.route({ prompt: "hello" }, { sessionKey: "session", runId: "old-run" });
  await f.observer.handler(output, { sessionKey: "session" });
  await f.observer.handler({ ...output, runId: "new-run" });
  // Existing pricing reasons remain intact alongside the correlation reason.
  await f.observer.handler({ ...output, usage: {} });
  f.observer.emitSummary();
  const rows = await f.rows(f.cost);
  assert.deepEqual(rows.map((row) => [row.requestId, row.requestIdReason]), [
    [null, "turn-identity-unavailable"],
    [null, "routing-hook-not-invoked"],
    [null, "turn-identity-unavailable"],
    [null, "aggregate-summary"],
  ]);
  assert.equal(rows[2].reason, "priced-but-usage-missing");
});

test("preflight cached routing binds its original decision to the model run", async (t) => {
  const f = await fixture(t);
  await f.route.preflight({ prompt: "hello" }, { sessionKey: "session" });
  await f.route({ prompt: "hello" }, { sessionKey: "session", runId: "model-run" });
  await f.observer.handler({ ...output, runId: "model-run" });
  assert.equal((await merged(f))[0].requestId, (await f.rows(f.cost))[0].requestId);
});

test("correlation expires, stays bounded, and scopes turn IDs by session", () => {
  let now = 0;
  const correlation = createRequestCorrelation({ now: () => now, ttlMs: 10, maxEntries: 2 });
  const remember = (runId) => correlation.remember({ requestId: runId }, { runId });
  remember("a"); remember("b"); remember("c");
  assert.equal(correlation.lookup({ runId: "a" }).requestId, null);
  assert.equal(correlation.lookup({ runId: "b" }).requestId, "b");
  now = 10;
  assert.equal(correlation.lookup({ runId: "b" }).requestId, null);
  correlation.remember({ requestId: "turn" }, {}, { sessionKey: "one", turnId: "1" });
  assert.equal(correlation.lookup({}, { sessionKey: "one", turnId: "1" }).requestId, "turn");
  assert.equal(correlation.lookup({}, { sessionKey: "two", turnId: "1" }).requestId, null);
});

test("standalone cost observer explicitly reports unavailable routing correlation", async () => {
  const rows = [];
  const observer = createCostObserver({ config: normalizeConfig({}), deps: {
    pricing, logger: { async write(row) { rows.push(row); } },
  } });
  await observer.handler(output);
  assert.equal(rows[0].requestId, null);
  assert.equal(rows[0].requestIdReason, "routing-correlation-unavailable");
});

test("duplicate resolution does not replace the logged decision ID", async (t) => {
  const f = await fixture(t);
  const context = { sessionKey: "session", runId: "run" };
  await f.route({ prompt: "hello" }, context);
  await f.route({ prompt: "hello" }, context);
  await f.observer.handler(output, context);
  const routing = await merged(f);
  assert.equal(routing.length, 1);
  assert.equal((await f.rows(f.cost))[0].requestId, routing[0].requestId);
});

// correlation: decision/run correlation is 1:1 — one model call, exactly one
// non-superseded routing record, and the cost row carries that record's id.
const callRows = async (f) => (await f.rows(f.cost)).filter((row) => row.kind === "call");
const live = (rows) => rows.filter((row) => !row.superseded);

test("correlation control: preflight then resolve with a matching fingerprint writes one record and one matching cost row", async (t) => {
  const f = await fixture(t); const ctx = { sessionKey: "s", runId: "r1" };
  await f.route.preflight({ prompt: "p" }, ctx);
  const early = await merged(f);
  assert.equal(early.length, 1, "the preflight's record is on disk at decision time, not held in memory");
  assert.equal(early[0].outcome, "pending");
  await f.route({ prompt: "p" }, ctx);
  await f.observer.handler({ ...output, runId: "r1" }, { sessionKey: "s" });
  const routing = await merged(f); const costs = await callRows(f);
  assert.equal(routing.length, 1);
  assert.equal(costs[0].requestId, routing[0].requestId);
  assert.equal(costs[0].supersededRequestIds, undefined);
});

test("correlation A: prompt format differs between the hooks (no runId at preflight) still hits the cache", async (t) => {
  const f = await fixture(t);
  await f.route.preflight({ prompt: "p" }, { sessionKey: "s" });
  await f.route({ prompt: "p + host-added prefix" }, { sessionKey: "s", runId: "r1" });
  await f.observer.handler({ ...output, runId: "r1" }, { sessionKey: "s" });
  const routing = await merged(f); const costs = await callRows(f);
  assert.equal(live(routing).length, 1);
  assert.equal(routing.length, 1);
  assert.equal(costs.length, 1);
  assert.equal(costs[0].requestId, live(routing)[0].requestId);
});

test("correlation A: a run id carried by both hooks matches even when the prompt differs", async (t) => {
  const f = await fixture(t);
  await f.route.preflight({ prompt: "p" }, { sessionKey: "s", runId: "r1" });
  await f.route({ prompt: "different" }, { sessionKey: "other-key", runId: "r1" });
  await f.observer.handler({ ...output, runId: "r1" });
  const routing = await merged(f);
  assert.equal(routing.length, 1);
  assert.equal((await callRows(f))[0].requestId, routing[0].requestId);
});

test("correlation A: the session fallback does not cross sessions, models or the short window", async (t) => {
  const f = await fixture(t);
  await f.route.preflight({ prompt: "p" }, { sessionKey: "s1", modelProviderId: "example", modelId: "a" });
  await f.route({ prompt: "q" }, { sessionKey: "s2", runId: "r2" });
  await f.route({ prompt: "q" }, { sessionKey: "s1", runId: "r3", modelProviderId: "example", modelId: "b" });
  await f.observer.handler({ ...output, runId: "r3" });
  f.requestCorrelation.flush(); // r2 never had a model call; flushing settles it
  const routing = await merged(f);
  // Three decisions, each on disk from the start: the preflight (still pending), r2 and r3.
  assert.equal(routing.length, 3);
  assert.equal(routing.filter((r) => r.outcome === "pending").length, 1, "only the untouched preflight is still pending");
  // r3's decision settled on its model call; the cost row carries it.
  const settled = routing.filter((r) => r.outcome === "model_call");
  assert.equal(settled.length, 1);
  assert.equal((await callRows(f))[0].requestId, settled[0].requestId);
});

test("correlation B: provider unavailable bypasses the cache; one live record, the stale preflight is superseded", async (t) => {
  const f = await fixture(t, null, { unavailable: (p) => p === "google", observe() {} });
  const ctx = { sessionKey: "s", runId: "r1", modelProviderId: "google", modelId: "flash" };
  await f.route.preflight({ prompt: "p" }, ctx);
  await f.route({ prompt: "p" }, ctx);
  await f.observer.handler({ ...output, runId: "r1" }, { sessionKey: "s" });
  const routing = await merged(f); const costs = await callRows(f);
  assert.equal(live(routing).length, 1);
  const stale = routing.filter((row) => row.superseded);
  assert.equal(stale.length, 1);
  assert.equal(stale[0].supersededBy, live(routing)[0].requestId);
  assert.equal(costs.length, 1);
  assert.equal(costs[0].requestId, live(routing)[0].requestId);
});

test("correlation: replacing a held preflight writes the old one once, superseded by the new decision", async (t) => {
  const f = await fixture(t); const ctx = { sessionKey: "s" };
  await f.route.preflight({ prompt: "p" }, ctx);
  await f.route.preflight({ prompt: "p2" }, ctx);
  await f.route({ prompt: "p2" }, { ...ctx, runId: "r1" });
  f.requestCorrelation.flush(); // the live decision's model call has not arrived yet
  const routing = await merged(f);
  assert.equal(routing.length, 2);
  assert.equal(live(routing).length, 1);
  assert.equal(routing.find((row) => row.superseded).supersededBy, live(routing)[0].requestId);
});

test("correlation C7: a repeat prompt suppressed by duplicate suppression carries the suppressing decision's id", async (t) => {
  const f = await fixture(t);
  await f.route({ prompt: "same" }, { sessionKey: "s", runId: "r1" });
  await f.route({ prompt: "same" }, { sessionKey: "s", runId: "r2" });
  await f.observer.handler({ ...output, runId: "r1" });
  await f.observer.handler({ ...output, runId: "r2" });
  const routing = await merged(f); const costs = await callRows(f);
  // 2.5.0-rc.3: the repeat's own model call gets its own record, linked to the suppressing decision.
  assert.equal(routing.length, 2);
  assert.equal(costs.length, 2);
  assert.equal(costs[0].requestId, routing[0].requestId);
  assert.equal(costs[1].requestId, routing[1].requestId);
  assert.equal(routing[1].duplicateOf, routing[0].requestId);
  assert.equal(costs[1].duplicateOf, routing[0].requestId);
  assert.notEqual(costs[1].requestId, null);
  assert.equal(costs[1].requestIdReason, "duplicate-prompt-suppressed");
  for (const r of routing) assert.equal(r.outcome, "model_call");
});

test("correlation C7: a suppressed repeat at preflight is keyed when its model hook runs", async (t) => {
  const f = await fixture(t);
  await f.route({ prompt: "same" }, { sessionKey: "s", runId: "r1" });
  await f.route.preflight({ prompt: "same" }, { sessionKey: "s" });
  await f.route({ prompt: "same" }, { sessionKey: "s", runId: "r2" });
  await f.observer.handler({ ...output, runId: "r2" });
  const routing = await merged(f);
  assert.equal(routing.length, 1);
  assert.equal((await callRows(f))[0].requestId, routing[0].requestId);
});

test("correlation: an overwritten correlation keeps the ids it replaced for the cost row", () => {
  const correlation = createRequestCorrelation();
  correlation.remember({ requestId: "one" }, { runId: "r" });
  correlation.remember({ requestId: "two" }, { runId: "r" });
  correlation.remember({ requestId: "two" }, { runId: "r" });
  assert.deepEqual(correlation.lookup({ runId: "r" }), { requestId: "two", supersededRequestIds: ["one"] });
});

test("correlation: a held preflight with no model call gets one unconsumed outcome when it expires", async (t) => {
  const f = await fixture(t);
  await f.route.preflight({ prompt: "p" }, { sessionKey: "s" });
  const realNow = Date.now; Date.now = () => realNow() + 61_000;
  try { await f.route.preflight({ prompt: "q" }, { sessionKey: "s2" }); } finally { Date.now = realNow; }
  const routing = await merged(f);
  assert.equal(routing.length, 2, "both decisions are on disk; only the first ended");
  assert.equal(routing.filter((r) => r.unconsumed).length, 1);
  assert.equal(routing.find((r) => r.unconsumed).outcome, "no_model_call");
  assert.equal(routing.find((r) => !r.unconsumed).outcome, "pending");
});
