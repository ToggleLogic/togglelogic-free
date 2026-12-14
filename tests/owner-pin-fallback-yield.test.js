/*
 * ToggleLogic (Free Tier) — an owner pin yields on host fallback candidates (node --test, no deps).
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
import { createDecisionCore, DECISION_API_VERSION, OWNER_PIN_YIELDED_FALLBACK } from "../src/core/decide.js";
import { createPinLifetime } from "../src/routing/pin-lifetime.js";

const PINNED = "openai/gpt-5.5";
const PRIMARY = { modelProviderId: "google", modelId: "gemini-3.5-flash" };
const FALLBACK_1 = { modelProviderId: "anthropic", modelId: "claude-haiku-4-5" };
const FALLBACK_2 = { modelProviderId: "anthropic", modelId: "claude-sonnet-4-6" };
const pricing = {
  async resolve() { return { provider: "example", priced: true, inputPerM: 1, outputPerM: 2 }; },
  costUsd() { return 0.00012; },
};
const call = (sel, runId) => ({ provider: sel.modelProviderId ?? sel.provider, model: sel.modelId ?? sel.model, runId, usage: { input: 100, output: 10 } });

async function fixture(t, { pin = { active: true, model_ref: PINNED } } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tl-yield-"));
  const statePath = path.join(dir, "owner_model_override.json");
  await fs.writeFile(statePath, JSON.stringify(pin));
  const config = normalizeConfig({ mode: "passthrough", ownerOverride: { enabled: true, statePath },
    costVisibility: { events: { path: path.join(dir, "events.jsonl") } } });
  const log = (name) => ({ enabled: true, path: path.join(dir, name), rotateSizeMb: 1 });
  const routing = createLogger(log("routing.jsonl"));
  const audit = createAuditLogger(log("audit.jsonl"));
  const cost = createLogger(log("cost.jsonl"));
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
  const costRows = async () => { await cost.flush(); return (await fs.readFile(cost.path, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map(JSON.parse); };
  let tick; startSweepTimer([() => requestCorrelation.sweep(), () => route.sweep()], { setIntervalFn: (fn) => { tick = fn; return { unref() {} }; } });
  return { route, read, costRows, observer, tick: () => tick() };
}

// Every model_call outcome has exactly one cost row with its requestId and every
// cost row's requestId has a model_call outcome; no id has two outcome lines.
async function assertOneToOne(f) {
  const { records, duplicateOutcomes } = await f.read();
  assert.equal(duplicateOutcomes, 0, "never two outcomes for one id");
  const modelCalls = records.filter((r) => r.outcome === "model_call").map((r) => r.requestId).sort();
  const costIds = (await f.costRows()).map((r) => r.requestId).sort();
  assert.deepEqual(costIds, modelCalls);
  return records;
}

test("the live sequence: the pinned first attempt fails; each host fallback candidate runs as itself; one record per model call", async (t) => {
  const f = await fixture(t);
  const base = { sessionKey: "agent:main:direct:owner", agentId: "main", trigger: "user", runId: "run-1" };
  const first = await f.route({ prompt: "[context] hello" }, { ...base, ...PRIMARY });
  assert.deepEqual(first, { modelOverride: "gpt-5.5", providerOverride: "openai" }, "the pin applies to the first attempt");
  // The turn's preflight arrives after the model hook, for the same run and model.
  await f.route.preflight({ prompt: "hello" }, { ...base, ...PRIMARY });
  await f.observer.handler(call({ provider: "openai", model: "gpt-5.5" }, "run-1"), { ...base, ...PRIMARY });
  // The pinned model failed; the host asks again for its own fallback candidates.
  const second = await f.route({ prompt: "[context] hello" }, { ...base, ...FALLBACK_1 });
  assert.deepEqual(second, {}, "no override: the host's fallback candidate runs, not the pin");
  await f.observer.handler(call(FALLBACK_1, "run-1"), { ...base, ...FALLBACK_1 });
  const third = await f.route({ prompt: "[context] hello" }, { ...base, ...FALLBACK_2 });
  assert.deepEqual(third, {});
  await f.observer.handler(call(FALLBACK_2, "run-1"), { ...base, ...FALLBACK_2 });

  const records = await assertOneToOne(f);
  // 2.6.1: the preflight after the model hook of the same run writes no record of
  // its own (before, it was written and then superseded by the first yield).
  assert.equal(records.length, 3);
  const [pinned, y1, y2] = records;
  assert.equal(pinned.selectionReason, "owner_override");
  assert.equal(pinned.selectedModel, PINNED);
  assert.equal(pinned.outcome, "model_call");
  assert.equal(records.some((r) => r.outcome === "superseded" || r.unconsumed), false, "no orphan preflight record");
  for (const [y, sel] of [[y1, FALLBACK_1], [y2, FALLBACK_2]]) {
    const ref = `${sel.modelProviderId}/${sel.modelId}`;
    assert.equal(y.selectionReason, OWNER_PIN_YIELDED_FALLBACK);
    assert.equal(y.selectedModel, ref);
    assert.equal(y.outcome, "model_call");
    assert.deepEqual(y.ownerPinYielded, { reason: OWNER_PIN_YIELDED_FALLBACK, scope: "all", failed_pinned_ref: PINNED, host_candidate: ref });
    assert.equal(y.pins.all.status, "not_applied");
    assert.equal(y.pins.all.reason, OWNER_PIN_YIELDED_FALLBACK);
  }
  const rows = await f.costRows();
  assert.equal(rows.length, 3, "three model calls, three cost rows");
  assert.deepEqual(rows.map((r) => r.requestId), [pinned.requestId, y1.requestId, y2.requestId]);
});

test("without a preflight: fallback yields; the next run of the session takes the pin again (sticky)", async (t) => {
  const f = await fixture(t);
  const base = { sessionKey: "agent:main:direct:owner", agentId: "main", trigger: "user" };
  assert.equal((await f.route({ prompt: "a" }, { ...base, runId: "r1", ...PRIMARY })).modelOverride, "gpt-5.5");
  await f.observer.handler(call({ provider: "openai", model: "gpt-5.5" }, "r1"), { ...base, runId: "r1" });
  assert.deepEqual(await f.route({ prompt: "a" }, { ...base, runId: "r1", ...FALLBACK_1 }), {});
  await f.observer.handler(call(FALLBACK_1, "r1"), { ...base, runId: "r1" });
  assert.equal((await f.route({ prompt: "b" }, { ...base, runId: "r2", ...PRIMARY })).modelOverride, "gpt-5.5", "a new run takes the pin");
  await f.observer.handler(call({ provider: "openai", model: "gpt-5.5" }, "r2"), { ...base, runId: "r2" });
  const records = await assertOneToOne(f);
  assert.deepEqual(records.map((r) => r.selectionReason), ["owner_override", OWNER_PIN_YIELDED_FALLBACK, "owner_override"]);
});

test("a preflight consumed by the first attempt still marks the run pinned; the fallback yields", async (t) => {
  const f = await fixture(t);
  const ctx = { sessionKey: "agent:main:direct:owner", agentId: "main", trigger: "user", runId: "r3" };
  await f.route.preflight({ prompt: "hi" }, { ...ctx, ...PRIMARY });
  assert.equal((await f.route({ prompt: "hi" }, { ...ctx, ...PRIMARY })).modelOverride, "gpt-5.5", "the held preflight is consumed");
  await f.observer.handler(call({ provider: "openai", model: "gpt-5.5" }, "r3"), ctx);
  assert.deepEqual(await f.route({ prompt: "hi" }, { ...ctx, ...FALLBACK_1 }), {});
  await f.observer.handler(call(FALLBACK_1, "r3"), ctx);
  const records = await assertOneToOne(f);
  assert.deepEqual(records.map((r) => [r.selectionReason, r.outcome]), [["owner_override", "model_call"], [OWNER_PIN_YIELDED_FALLBACK, "model_call"]]);
});

// Core-level: the signal is a second model-hook ask for the SAME run with a
// DIFFERENT model. A preflight never yields; the same model asked again keeps the pin.
function coreHarness({ defaultPinLifetime = null, start = Date.now() } = {}) {
  const dir = fs.mkdtemp(path.join(os.tmpdir(), "tl-yield-core-"));
  return dir.then(async (d) => {
    const statePath = path.join(d, "pins.json");
    await fs.writeFile(statePath, JSON.stringify({ schema: "togglelogic-owner-pins/v2", pins: { all: { active: true, model_ref: PINNED, set_by: "test", set_at_ms: start } } }));
    const policy = normalizeConfig({ mode: "passthrough", ownerOverride: { enabled: true, statePath, lifetimeStatePath: path.join(d, "life.json"), ...(defaultPinLifetime ? { defaultPinLifetime } : {}) } });
    const audit = { events: [], emit(e) { this.events.push(e); } };
    const now = { t: start };
    const life = createPinLifetime({ ownerOverride: policy.ownerOverride, clock: () => now.t, audit, instanceId: "p" });
    const core = createDecisionCore({ policy, services: { seam: { status: () => "unavailable" }, audit, pinLifetime: life }, version: "t" });
    let n = 0;
    const decide = async (context, { preflight = false } = {}) => {
      const decision = { requestId: `r${++n}`, selectedModel: null, selectedProvider: null, selectionReason: "passthrough", selectionDetails: {}, mode: null };
      const ref = `${context.modelProviderId}/${context.modelId}`;
      const res = await core.decide({ apiVersion: DECISION_API_VERSION, requestId: decision.requestId, agent: "main", defaultRef: ref,
        requested: { ref, provider: context.modelProviderId, model: context.modelId, source: "default" }, candidates: [], fallbacks: [],
        host: { event: {}, context }, ...(preflight ? { preflight: true } : {}) }, { decision });
      return { res, decision };
    };
    return { decide, audit, life, now, cleanup: () => fs.rm(d, { recursive: true, force: true }) };
  });
}

test("core: a preflight never yields, the same model asked again keeps the pin, another run is unaffected", async (t) => {
  const h = await coreHarness(); t.after(h.cleanup);
  const ctx = { trigger: "user", runId: "c1", sessionKey: "s" };
  assert.equal((await h.decide({ ...ctx, ...PRIMARY })).res.reason, "owner_override");
  assert.equal((await h.decide({ ...ctx, ...FALLBACK_1 }, { preflight: true })).res.reason, "owner_override", "a preflight is not a fallback attempt");
  assert.equal((await h.decide({ ...ctx, ...PRIMARY })).res.reason, "owner_override", "the same model again is a retry of the pinned attempt, not a fallback");
  const y = await h.decide({ ...ctx, ...FALLBACK_1 });
  assert.equal(y.res.reason, OWNER_PIN_YIELDED_FALLBACK);
  assert.equal(y.res.decision.action, "passthrough");
  assert.deepEqual(y.res.rationale.details, { matched_rule: OWNER_PIN_YIELDED_FALLBACK, scope: "all", failed_pinned_ref: PINNED, host_candidate: "anthropic/claude-haiku-4-5" });
  assert.equal((await h.decide({ ...ctx, runId: "c2", ...FALLBACK_1 })).res.reason, "owner_override", "another run's first attempt takes the pin");
  const routed = h.audit.events.filter((e) => e.event === "routing.decision" && e.correlationId === y.decision.requestId);
  assert.equal(routed.length, 1, "one routing audit event for the yielded attempt");
});

test("core: a task pin's fallback yields but stays bound; the final reply after the fallback releases it once", async (t) => {
  const h = await coreHarness({ defaultPinLifetime: "task" }); t.after(h.cleanup);
  const ctx = { trigger: "user", runId: "k1", sessionKey: "s" };
  h.now.t += 1_000;
  assert.equal((await h.decide({ ...ctx, ...PRIMARY })).res.reason, "owner_override");
  h.life.observeOutput({ runId: "k1", lastAssistant: { stopReason: "error" } }, {});
  assert.equal((await h.decide({ ...ctx, ...FALLBACK_1 })).res.reason, OWNER_PIN_YIELDED_FALLBACK);
  assert.equal(h.audit.events.filter((e) => e.event === "owner_pin_released").length, 0, "the fallback attempt cancels the pending release");
  h.life.observeReply({ kind: "final", runId: "k1", sessionKey: "s" }, {});
  const released = h.audit.events.filter((e) => e.event === "owner_pin_released");
  assert.equal(released.length, 1);
  assert.equal(released[0].details.reason, "task_complete");
  const next = await h.decide({ ...ctx, runId: "k2", ...PRIMARY });
  assert.equal(next.res.pins.all.reason, "pin_released");
});
