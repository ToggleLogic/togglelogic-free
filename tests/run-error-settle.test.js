/*
 * ToggleLogic (Free Tier) — a run that fails before any model call settles no_model_call run_error (node --test, no deps).
 * (c) 2026 Motherboard, Inc. Source-available under the ToggleLogic Free-Tier
 * License (see LICENSE); all rights reserved.
 * PATENT PENDING.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { outcomePathFor } from "../src/routing/outcome-path.js";
import { createRequestCorrelation, SETTLE_CEILING_MS, RUN_END_GRACE_MS } from "../src/routing/request-correlation.js";
import { createInterceptor } from "../src/routing/interceptor.js";
import { createCostObserver } from "../src/usage/cost-observer.js";
import { createLogger } from "../src/observability/logger.js";
import { normalizeConfig } from "../src/config/normalize.js";
import { registerCapabilities, observeAgentEnd, observeScheduledRunFinished } from "../src/capabilities.js";

const MIN = 60_000;
const SEC = 1_000;
const pricing = {
  async resolve() { return { provider: "x", priced: true, inputPerM: 1, outputPerM: 2 }; },
  costUsd() { return 0.026; },
};

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tl-run-error-"));
  let clock = 1_800_000_000_000;
  const config = normalizeConfig({ mode: "passthrough", costVisibility: { events: { path: path.join(dir, "events.jsonl") } } });
  const log = (name) => ({ enabled: true, path: path.join(dir, name), rotateSizeMb: 1 });
  const routing = createLogger(log("routing.jsonl"));
  const cost = createLogger(log("cost.jsonl"));
  const requestCorrelation = createRequestCorrelation({ now: () => clock });
  const route = createInterceptor({ config, logger: routing, version: "test", requestCorrelation, seam: { status: () => "unavailable" } });
  const observer = createCostObserver({ config, requestCorrelation, deps: { pricing, logger: cost, now: () => clock } });
  t.after(async () => {
    await observer.flushBalances(); await observer.budgets.flush();
    await Promise.all([routing.flush(), cost.flush(), observer.events.flush()]);
    await fs.rm(dir, { recursive: true, force: true });
  });
  const lines = async (file) => (await fs.readFile(file, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map(JSON.parse);
  const outcomes = async () => { await routing.outcomes.flush(); return lines(outcomePathFor(routing.path)); };
  const decisions = async () => { await routing.flush(); return lines(routing.path); };
  const calls = async () => { await cost.flush(); return (await lines(cost.path)).filter((r) => r.kind === "call"); };
  const start = clock;
  const runTo = (to) => { while (clock + MIN <= start + to) { clock += MIN; requestCorrelation.sweep(); } clock = start + to; requestCorrelation.sweep(); };
  return { route, observer, requestCorrelation, outcomes, decisions, calls, runTo, at: (ms) => { clock = start + ms; } };
}

async function assertStrictGate(f) {
  const decisions = await f.decisions(); const outcomes = await f.outcomes(); const calls = await f.calls();
  assert.equal(outcomes.length, decisions.length, "one outcome line per decision");
  assert.equal(new Set(outcomes.map((o) => o.requestId)).size, outcomes.length, "no id has two outcome lines");
  assert.deepEqual(calls.map((c) => c.requestId).sort(), outcomes.filter((o) => o.outcome === "model_call").map((o) => o.requestId).sort(), "model_call ids == call-row ids");
  assert.equal(outcomes.some((o) => o.outcome === "unsettled_at_ceiling"), false, "nothing waits for the ceiling");
  return { decisions, outcomes, calls };
}

// The failing run shape: a scheduled run decides, the host refuses it before any
// model call (no llm_input, no reply, no call row) and reports the scheduled run
// finished in error for the run's own session.
const CRON = { agentId: "main", sessionKey: "agent:main:cron:job-1:run:s-1", runId: "run-cron-1", trigger: "cron", jobId: "job-1", modelProviderId: "google", modelId: "gemini-3.5-flash" };
const cronFinishedError = { action: "finished", jobId: "job-1", status: "error", error: "credentials not configured for this provider", sessionKey: CRON.sessionKey, runId: "cron:job-1:1" };

test("a scheduled run refused before any model call settles no_model_call run_error after the grace, never at the ceiling", async (t) => {
  const f = await fixture(t);
  await f.route({ prompt: "daily summary" }, CRON);
  f.at(30); observeScheduledRunFinished(f.requestCorrelation, cronFinishedError);
  f.runTo(30 + RUN_END_GRACE_MS - SEC);
  assert.deepEqual(await f.outcomes(), [], "nothing before the grace");
  f.runTo(30 + RUN_END_GRACE_MS + MIN);
  const [line] = await f.outcomes();
  assert.equal(line.outcome, "no_model_call");
  assert.equal(line.settleReason, "run_error");
  f.runTo(SETTLE_CEILING_MS + 10 * MIN);
  const { outcomes } = await assertStrictGate(f);
  assert.equal(outcomes.length, 1);
});

test("an agent end with an error for a run that never started a model attempt settles run_error; a successful end does nothing", async (t) => {
  const f = await fixture(t);
  const ctx = { agentId: "main", sessionKey: "agent:main:chat:direct:owner", runId: "run-err", trigger: "user", modelProviderId: "google", modelId: "gemini-3.5-flash" };
  await f.route({ prompt: "q" }, ctx);
  await f.route({ prompt: "q2" }, { ...ctx, runId: "run-ok" });
  f.at(5 * SEC);
  observeAgentEnd(f.requestCorrelation, { runId: "run-ok", success: true, messages: [] }, { ...ctx, runId: "run-ok" });
  observeAgentEnd(f.requestCorrelation, { success: false, error: "refused", messages: [] }, ctx);   // run id from the context
  f.runTo(5 * SEC + RUN_END_GRACE_MS + MIN);
  const outcomes = await f.outcomes();
  assert.equal(outcomes.length, 1, "the successful run's decision still waits");
  assert.deepEqual([outcomes[0].outcome, outcomes[0].settleReason], ["no_model_call", "run_error"]);
});

test("a run error never pre-settles a run that started a model attempt (long-run guarantee): its call row settles model_call", async (t) => {
  const f = await fixture(t);
  await f.route({ prompt: "long task" }, CRON);
  f.at(1 * SEC); f.requestCorrelation.noteAttempt({ runId: CRON.runId }, CRON);
  f.at(2 * SEC); observeScheduledRunFinished(f.requestCorrelation, cronFinishedError);
  observeAgentEnd(f.requestCorrelation, { runId: CRON.runId, success: false, error: "timeout", messages: [] }, CRON);
  f.runTo(40 * MIN);
  assert.deepEqual(await f.outcomes(), [], "a run that reached a model is not settled by the error");
  await f.observer.handler({ provider: "google", model: "gemini-3.5-flash", runId: CRON.runId, usage: { input: 10, output: 5 } }, CRON);
  f.runTo(SETTLE_CEILING_MS + 10 * MIN);
  const { outcomes } = await assertStrictGate(f);
  assert.equal(outcomes[0].outcome, "model_call");
});

test("a model attempt or a routing hook of the run inside the grace cancels a run-error end (a host retry of the same run)", async (t) => {
  for (const which of ["attempt", "hook"]) {
    const f = await fixture(t);
    await f.route({ prompt: "retry me" }, CRON);
    f.at(1 * SEC); observeScheduledRunFinished(f.requestCorrelation, cronFinishedError);
    f.at(20 * SEC);
    if (which === "attempt") f.requestCorrelation.noteAttempt({ runId: CRON.runId }, CRON);
    else f.requestCorrelation.noteHook({}, CRON);
    f.runTo(30 * MIN);
    assert.deepEqual(await f.outcomes(), [], which);
  }
});

test("a scheduled-run error ends only scheduled decisions of that session; other statuses and actions end nothing", async (t) => {
  const f = await fixture(t);
  const shared = "agent:main:main";
  await f.route({ prompt: "interactive" }, { agentId: "main", sessionKey: shared, runId: "run-i", trigger: "user", modelProviderId: "google", modelId: "gemini-3.5-flash" });
  await f.route({ prompt: "other job" }, { ...CRON, sessionKey: "agent:main:cron:job-2:run:s-2", runId: "run-cron-2", jobId: "job-2" });
  f.at(5 * SEC);
  observeScheduledRunFinished(f.requestCorrelation, { ...cronFinishedError, sessionKey: shared });       // a job that runs in a shared session
  observeScheduledRunFinished(f.requestCorrelation, { ...cronFinishedError, sessionKey: "agent:main:cron:job-2:run:s-2", status: "ok" });
  observeScheduledRunFinished(f.requestCorrelation, { ...cronFinishedError, sessionKey: "agent:main:cron:job-2:run:s-2", action: "started" });
  observeScheduledRunFinished(f.requestCorrelation, { ...cronFinishedError, sessionKey: undefined });
  f.runTo(30 * MIN);
  assert.deepEqual(await f.outcomes(), []);
});

test("the child-answered run_ended path is unchanged and keeps its reason", async (t) => {
  const f = await fixture(t);
  const parent = { agentId: "main", sessionKey: "agent:main:chat:direct:owner", runId: "run-parent", trigger: "user", modelProviderId: "google", modelId: "gemini-3.5-flash" };
  await f.route({ prompt: "q" }, parent);
  f.at(8 * SEC); f.requestCorrelation.endRun({ kind: "final", sessionKey: parent.sessionKey }, {});
  f.runTo(8 * SEC + RUN_END_GRACE_MS + MIN);
  const [line] = await f.outcomes();
  assert.deepEqual([line.outcome, line.settleReason], ["no_model_call", "run_ended"]);
});

test("wiring: the exact failing shape through the real hooks — a writing-class scheduled run keeps gemini and settles run_error from cron_changed", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "tl-run-error-wire-"));
  const now = { t: 1_800_000_000_000 };
  const hooks = new Map();
  const api = {
    config: { agents: { defaults: { model: { primary: "google/gemini-3.5-flash" }, models: { "google/gemini-3.5-flash": {}, "anthropic/claude-sonnet-4-6": {} } } },
      auth: { profiles: { "google:default": { provider: "google", mode: "api_key" } } }, plugins: { entries: { togglelogic: { hooks: { allowConversationAccess: true } } } } },
    runtime: { version: "2026.11.10" },
    logger: { warn() {}, info() {} }, on(name, handler) { hooks.set(name, [...(hooks.get(name) ?? []), handler]); },
  };
  const routingPath = path.join(dir, "routing.jsonl");
  const raw = { mode: "passthrough", workClasses: { writing: { route: ["family:anthropic/claude-sonnet"] } }, features: { routing: { enabled: true } },
    logging: { enabled: true, path: routingPath }, audit: { path: path.join(dir, "audit.jsonl") }, costVisibility: { events: { path: path.join(dir, "events.jsonl") } } };
  registerCapabilities({ api, config: normalizeConfig(raw), version: "wire-test", fallbackLogger: api.logger, audit: { emit() {} }, clock: () => now.t });
  assert.equal(hooks.get("agent_end")?.length, 1, "agent_end is observed");
  assert.equal(hooks.get("cron_changed")?.length, 1, "cron_changed is observed");
  const override = await hooks.get("before_model_resolve")[0]({ prompt: "daily summary" }, { ...CRON, taskType: "writing" });
  assert.deepEqual(override, {}, "the scheduled run keeps google/gemini-3.5-flash");
  now.t += 30;
  for (const h of hooks.get("cron_changed")) h(cronFinishedError, {});
  now.t += RUN_END_GRACE_MS + SEC;
  await hooks.get("before_model_resolve")[0]({ prompt: "next" }, { ...CRON, runId: "run-next", sessionKey: "agent:main:cron:job-1:run:s-2" });   // a decision sweeps
  const read = (file) => readFileSync(file, { encoding: "utf8", flag: "a+" }).trim().split("\n").filter(Boolean).map(JSON.parse);
  let outcomes = []; let decisions = [];
  for (let i = 0; i < 50; i++) {
    outcomes = read(outcomePathFor(routingPath)); decisions = read(routingPath);
    if (outcomes.length && decisions.length >= 2) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(decisions[0].selectionReason, "work_class_skipped_auth_profile");
  assert.equal(decisions[0].selectedModel, "google/gemini-3.5-flash");
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].requestId, decisions[0].requestId);
  assert.deepEqual([outcomes[0].outcome, outcomes[0].settleReason], ["no_model_call", "run_error"]);
});
