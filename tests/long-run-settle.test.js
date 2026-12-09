/*
 * ToggleLogic (Free Tier) — long-run settle and one-record-per-model-call tests (node --test, no deps).
 * (c) 2026 Motherboard, Inc. Source-available under the ToggleLogic Free-Tier
 * License (see LICENSE); all rights reserved.
 * PATENT PENDING.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readFileSync } from "node:fs";
import { readRoutingWithOutcomes } from "../src/routing/outcomes.js";
import { outcomePathFor } from "../src/routing/outcome-path.js";
import { createRequestCorrelation, SETTLE_CEILING_MS, RUN_END_GRACE_MS } from "../src/routing/request-correlation.js";
import { createInterceptor } from "../src/routing/interceptor.js";
import { createCostObserver } from "../src/usage/cost-observer.js";
import { createLogger } from "../src/observability/logger.js";
import { createAuditLogger } from "../src/audit/audit-logger.js";
import { normalizeConfig } from "../src/config/normalize.js";

const MIN = 60_000;
const pricing = {
  async resolve() { return { provider: "google", priced: true, inputPerM: 1, outputPerM: 2 }; },
  costUsd() { return 0.00012; },
};
// A run attempt that ended on a provider 429: the host reports it with no usage.
const rateLimited = (runId) => ({ provider: "google", model: "gemini-3.5-flash", runId,
  lastAssistant: { role: "assistant", provider: "google", model: "gemini-3.5-flash", stopReason: "error", errorMessage: "HTTP 429 rate limit" } });
const ok = (runId) => ({ provider: "google", model: "gemini-3.5-flash", runId, usage: { input: 100, output: 10 } });

async function fixture(t, options = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tl-long-run-"));
  let clock = 1_800_000_000_000;
  const config = normalizeConfig({ mode: "passthrough", costVisibility: { events: { path: path.join(dir, "events.jsonl") } } });
  const log = (name) => ({ enabled: true, path: path.join(dir, name), rotateSizeMb: 1 });
  const routing = createLogger(log("routing.jsonl"));
  const audit = createAuditLogger(log("audit.jsonl"));
  const cost = createLogger(log("cost.jsonl"));
  const requestCorrelation = createRequestCorrelation({ now: () => clock, ...options });
  const route = createInterceptor({ config, logger: routing, audit, version: "test", requestCorrelation, seam: { status: () => "unavailable" } });
  const observer = createCostObserver({ config, requestCorrelation, deps: { pricing, logger: cost, now: () => clock } });
  t.after(async () => {
    await observer.flushBalances(); await observer.budgets.flush();
    await Promise.all([routing.flush(), audit.flush(), cost.flush(), observer.events.flush()]);
    await fs.rm(dir, { recursive: true, force: true });
  });
  const lines = async (file) => (await fs.readFile(file, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map(JSON.parse);
  const read = async () => { await routing.flush(); await routing.outcomes.flush(); return readRoutingWithOutcomes(routing.path); };
  const outcomes = async () => { await routing.outcomes.flush(); return lines(outcomePathFor(routing.path)); };
  const decisions = async () => { await routing.flush(); return lines(routing.path); };
  const calls = async () => { await cost.flush(); return (await lines(cost.path)).filter((r) => r.kind === "call"); };
  // The host timer: one sweep a minute, from the current time up to `to` ms after the start.
  const start = clock;
  const runTo = (to) => { while (clock + MIN <= start + to) { clock += MIN; requestCorrelation.sweep(); } clock = start + to; requestCorrelation.sweep(); };
  return { route, observer, requestCorrelation, read, outcomes, decisions, calls, runTo, at: (ms) => { clock = start + ms; } };
}

// The strict gate: decisions == outcome lines; model_call outcome ids == call-row ids, 1:1 both ways.
async function assertStrictGate(f) {
  const decisions = await f.decisions(); const outcomes = await f.outcomes(); const calls = await f.calls();
  assert.equal(outcomes.length, decisions.length, "one outcome line per decision");
  assert.equal(new Set(outcomes.map((o) => o.requestId)).size, outcomes.length, "no id has two outcome lines");
  const modelCalls = outcomes.filter((o) => o.outcome === "model_call").map((o) => o.requestId).sort();
  const callIds = calls.map((c) => c.requestId).sort();
  assert.equal(new Set(callIds).size, callIds.length, "no requestId on two call rows");
  assert.deepEqual(callIds, modelCalls, "model_call outcome ids == call-row ids");
  return { decisions, outcomes, calls };
}

const slack = { sessionKey: "agent:main:chat:channel-1", runId: "run-long", agentId: "main", modelProviderId: "google", modelId: "gemini-3.5-flash" };
const briefing = { prompt: "daily summary" };

test("long-run replay: decision, a suppressed repeat 55 ms later, calls at +28 and +52 min, 429 end -> 2 decisions, 2 model_call outcomes, 2 call rows, 1:1", async (t) => {
  const f = await fixture(t);
  await f.route(briefing, slack);                       // the run's decision
  f.at(55); await f.route(briefing, slack);              // the host asks again 55 ms later: suppressed repeat (C7)
  assert.equal((await f.decisions()).length, 1);
  f.runTo(10 * MIN + 9_217);                             // where 2.5.0-rc.2 settled it no_model_call
  assert.deepEqual(await f.outcomes(), [], "a decision whose run is live is not settled by age");
  f.runTo(28 * MIN - 600);
  f.at(28 * MIN - 600); await f.observer.handler(rateLimited("run-long"), slack);   // the first attempt ends on a 429
  f.runTo(52 * MIN - 1_000);
  f.at(52 * MIN - 1_000); await f.observer.handler(rateLimited("run-long"), slack); // the same-model retry (no routing hook) ends on a 429
  f.runTo(4 * 60 * MIN);                                 // the run ends on the 429 with no final reply; past the ceiling
  const { decisions, outcomes, calls } = await assertStrictGate(f);
  assert.equal(decisions.length, 2);
  assert.equal(outcomes.length, 2);
  assert.equal(calls.length, 2);
  for (const o of outcomes) assert.equal(o.outcome, "model_call");
  const [first, second] = decisions;
  assert.equal(second.duplicateOf, first.requestId, "the second call's record is linked to the first decision");
  assert.equal(second.selectionReason, first.selectionReason);
  assert.equal(calls[0].requestId, first.requestId);
  assert.equal(calls[0].requestIdReason, "duplicate-prompt-suppressed");
  assert.equal(calls[1].requestId, second.requestId);
  assert.equal(calls[1].duplicateOf, first.requestId);
  for (const c of calls) assert.equal(c.reason, "priced-but-usage-missing");
});

test("the live run past one hour: every later attempt's call row gets its own record, none falls to routing-hook-not-invoked", async (t) => {
  const f = await fixture(t);
  await f.route(briefing, slack);
  f.at(55); await f.route(briefing, slack);
  for (const at of [28 * MIN, 52 * MIN, 79 * MIN, 102 * MIN, 102 * MIN + 44_000]) {
    f.runTo(at); await f.observer.handler(rateLimited("run-long"), slack);
  }
  f.runTo(5 * 60 * MIN);
  const { decisions, calls } = await assertStrictGate(f);
  assert.equal(decisions.length, 5);
  assert.equal(calls.filter((c) => c.requestId === null).length, 0);
  for (const d of decisions.slice(1)) assert.equal(d.duplicateOf, decisions[0].requestId);
});

test("a truly idle decision settles once: unsettled_at_ceiling with a typed reason after the ceiling, nothing before, nothing after", async (t) => {
  const f = await fixture(t);
  await f.route({ prompt: "never called" }, { ...slack, runId: "run-idle" });
  f.runTo(SETTLE_CEILING_MS - MIN);
  assert.deepEqual(await f.outcomes(), []);
  f.runTo(SETTLE_CEILING_MS + 3 * MIN);
  const [line, ...rest] = await f.outcomes();
  assert.equal(rest.length, 0, "exactly one outcome line");
  assert.equal(line.outcome, "unsettled_at_ceiling");
  assert.equal(line.settleReason, "settle_ceiling");
  assert.equal(line.settleCeilingMs, SETTLE_CEILING_MS);
  await assertStrictGate(f);
});

test("an idle decision whose run sends its final reply settles no_model_call once, after the run-end grace", async (t) => {
  const f = await fixture(t);
  await f.route({ prompt: "answered without a model" }, { ...slack, runId: "run-r" });
  f.runTo(2 * MIN);
  f.requestCorrelation.endRun({ kind: "block", runId: "run-r" }, {});
  f.requestCorrelation.endRun({ kind: "final", runId: "run-other" }, {});
  f.runTo(10 * MIN);
  assert.deepEqual(await f.outcomes(), [], "a block reply or another run's final reply does not end this run");
  f.requestCorrelation.endRun({ kind: "final", runId: "run-r" }, {});
  f.runTo(10 * MIN + RUN_END_GRACE_MS - 1);
  assert.deepEqual(await f.outcomes(), []);
  f.runTo(30 * MIN);
  const lines = await f.outcomes();
  assert.equal(lines.length, 1);
  assert.equal(lines[0].outcome, "no_model_call");
  assert.equal(lines[0].settleReason, "run_ended");
  await assertStrictGate(f);
});

test("a cost row that arrives inside the run-end grace settles model_call, not no_model_call", async (t) => {
  const f = await fixture(t);
  await f.route({ prompt: "q" }, { ...slack, runId: "run-g" });
  f.runTo(MIN);
  f.requestCorrelation.endRun({ kind: "final", runId: "run-g" }, {});
  f.runTo(MIN + 30_000);
  await f.observer.handler(ok("run-g"), { ...slack, runId: "run-g" });
  f.runTo(10 * MIN);
  const { outcomes } = await assertStrictGate(f);
  assert.deepEqual(outcomes.map((o) => o.outcome), ["model_call"]);
});

test("a decision no identity reaches any more (its run's identity now routes another decision) still settles no_model_call after the settle window", async (t) => {
  const f = await fixture(t);
  await f.route({ prompt: "first form" }, slack);
  f.at(20); await f.route({ prompt: "second form" }, slack);   // same run, another prompt: a new decision takes the identity
  f.at(5_000); await f.observer.handler(ok("run-long"), slack);
  f.runTo(9 * MIN);
  assert.equal((await f.outcomes()).length, 1);
  f.runTo(11 * MIN);
  const { outcomes, calls } = await assertStrictGate(f);
  assert.deepEqual(outcomes.map((o) => o.outcome).sort(), ["model_call", "no_model_call"]);
  assert.equal(outcomes.find((o) => o.outcome === "no_model_call").settleReason, undefined, "the pre-rc.3 path, unchanged");
  assert.equal(calls[0].supersededRequestIds.length, 1);
});

test("every llm_output handler gets the same answer for one host event: a second lookup never forks a record", async (t) => {
  const f = await fixture(t);
  await f.route({ prompt: "q" }, slack);
  const event = ok("run-long");
  const a = f.requestCorrelation.peek(event, slack);
  const b = f.requestCorrelation.lookup(event, slack);
  const c = f.requestCorrelation.lookup(event, slack);
  assert.equal(a.requestId, b.requestId);
  assert.deepEqual(c, b);
  f.runTo(30 * MIN);
  assert.equal((await f.decisions()).length, 1);
  assert.deepEqual((await f.outcomes()).map((o) => o.outcome), ["model_call"]);
});

test("the ceiling is configurable (routing.settleCeilingMinutes, default 120, at least 10) and declared in the manifest", () => {
  assert.equal(normalizeConfig({}).routing.settleCeilingMinutes, 120);
  assert.equal(normalizeConfig({ routing: { settleCeilingMinutes: 240 } }).routing.settleCeilingMinutes, 240);
  assert.equal(normalizeConfig({ routing: { settleCeilingMinutes: 5 } }).routing.settleCeilingMinutes, 120);
  assert.ok(SETTLE_CEILING_MS >= 2 * 60 * MIN);
  const manifest = JSON.parse(readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));
  const field = manifest.configSchema.properties.routing.properties.settleCeilingMinutes;
  assert.equal(field.default, 120);
  assert.equal(field.minimum, 10);
});

test("a configured ceiling is honoured", async (t) => {
  const f = await fixture(t, { settleCeilingMs: 240 * MIN });
  await f.route({ prompt: "idle" }, { ...slack, runId: "run-c" });
  f.runTo(239 * MIN);
  assert.deepEqual(await f.outcomes(), []);
  f.runTo(241 * MIN);
  assert.deepEqual((await f.outcomes()).map((o) => o.outcome), ["unsettled_at_ceiling"]);
});
