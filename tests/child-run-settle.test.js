/*
 * ToggleLogic (Free Tier) — a turn answered by a child run settles its decision (node --test, no deps).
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
import { readRoutingWithOutcomes } from "../src/routing/outcomes.js";
import { outcomePathFor } from "../src/routing/outcome-path.js";
import { createRequestCorrelation, SETTLE_CEILING_MS, RUN_END_GRACE_MS } from "../src/routing/request-correlation.js";
import { createInterceptor } from "../src/routing/interceptor.js";
import { createCostObserver } from "../src/usage/cost-observer.js";
import { createLogger } from "../src/observability/logger.js";
import { createAuditLogger } from "../src/audit/audit-logger.js";
import { normalizeConfig } from "../src/config/normalize.js";
import { registerCapabilities } from "../src/capabilities.js";

const MIN = 60_000;
const SEC = 1_000;
const pricing = {
  async resolve() { return { provider: "x", priced: true, inputPerM: 1, outputPerM: 2 }; },
  costUsd() { return 0.026; },
};

async function fixture(t, options = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tl-child-run-"));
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
  const outcomes = async () => { await routing.outcomes.flush(); return lines(outcomePathFor(routing.path)); };
  const decisions = async () => { await routing.flush(); return lines(routing.path); };
  const calls = async () => { await cost.flush(); return (await lines(cost.path)).filter((r) => r.kind === "call"); };
  const start = clock;
  const runTo = (to) => { while (clock + MIN <= start + to) { clock += MIN; requestCorrelation.sweep(); } clock = start + to; requestCorrelation.sweep(); };
  return { route, observer, requestCorrelation, outcomes, decisions, calls, runTo, at: (ms) => { clock = start + ms; }, read: async () => { await routing.flush(); await routing.outcomes.flush(); return readRoutingWithOutcomes(routing.path); } };
}

async function assertStrictGate(f) {
  const decisions = await f.decisions(); const outcomes = await f.outcomes(); const calls = await f.calls();
  assert.equal(outcomes.length, decisions.length, "one outcome line per decision");
  assert.equal(new Set(outcomes.map((o) => o.requestId)).size, outcomes.length, "no id has two outcome lines");
  const modelCalls = outcomes.filter((o) => o.outcome === "model_call").map((o) => o.requestId).sort();
  assert.deepEqual(calls.map((c) => c.requestId).sort(), modelCalls, "model_call outcome ids == call-row ids");
  return { decisions, outcomes, calls };
}

// The turn shape: an inbound DM; the main run decides (passthrough); a plugin
// claims the turn and runs a skill as a child run in its own session on another
// model; the child's output is sent as the turn's final reply.
const PARENT = { sessionKey: "agent:main:telegram:direct:owner", runId: "run-parent", agentId: "main", modelProviderId: "google", modelId: "gemini-3.5-flash" };
const CHILD = { sessionKey: "agent:main:skill:child-1", runId: "skill-child-1", agentId: "main", modelProviderId: "xai", modelId: "grok-4.3" };
const childCall = { provider: "xai", model: "grok-4.3", runId: CHILD.runId, usage: { input: 900, output: 300 } };

async function childTurn(f, { finalReply }) {
  await f.route({ prompt: "summarise this video" }, PARENT);                       // parent decision, t = 0
  f.at(483); await f.route({ prompt: "skill: transcript" }, CHILD);                // child decision 1
  f.at(495); await f.route({ prompt: "skill: transcript, tools" }, CHILD);         // child decision 2 takes the child run identity
  f.at(500); f.requestCorrelation.noteAttempt({ runId: CHILD.runId }, CHILD);      // the child calls its model
  f.at(8 * SEC + 200); await f.observer.handler(childCall, CHILD);                // the child's priced call row
  f.at(8 * SEC + 270); f.requestCorrelation.endRun(finalReply, {});              // the final reply of the turn
}

for (const [label, finalReply] of [
  ["the final reply carries the child's run id", { kind: "final", runId: CHILD.runId, sessionKey: PARENT.sessionKey }],
  ["the final reply carries no run id", { kind: "final", sessionKey: PARENT.sessionKey }],
]) {
  test(`a turn answered by a child run (${label}): the parent passthrough decision settles no_model_call run_ended within the grace; child outcomes unchanged`, async (t) => {
    const f = await fixture(t);
    await childTurn(f, { finalReply });
    f.runTo(8 * SEC + 270 + RUN_END_GRACE_MS - SEC);
    const [parent, child1, child2] = await f.decisions();
    assert.equal(parent.selectionReason, "passthrough");
    assert.equal((await f.outcomes()).some((o) => o.requestId === parent.requestId), false, "nothing before the grace");
    f.runTo(8 * SEC + 270 + RUN_END_GRACE_MS + MIN);
    const settledParent = (await f.outcomes()).find((o) => o.requestId === parent.requestId);
    assert.equal(settledParent.outcome, "no_model_call");
    assert.equal(settledParent.settleReason, "run_ended");
    f.runTo(SETTLE_CEILING_MS + 10 * MIN);
    const { outcomes, calls } = await assertStrictGate(f);
    const of = (d) => outcomes.find((o) => o.requestId === d.requestId);
    assert.equal(outcomes.filter((o) => o.requestId === parent.requestId).length, 1, "one outcome line, not unsettled_at_ceiling later");
    assert.equal(of(child2).outcome, "model_call", "the child's call settles its own decision");
    assert.equal(of(child1).outcome, "no_model_call");
    assert.equal(of(child1).settleReason, undefined, "the unreachable child decision keeps the pre-rc.3 path");
    assert.deepEqual(calls.map((c) => [c.requestId, c.model]), [[child2.requestId, "grok-4.3"]]);
    assert.equal(outcomes.some((o) => o.outcome === "unsettled_at_ceiling"), false);
  });
}

test("a final reply that names neither the parent's run nor its session does not end it: the parent waits for the ceiling", async (t) => {
  const f = await fixture(t);
  await childTurn(f, { finalReply: { kind: "final", runId: CHILD.runId } });     // no session key: nothing ties the reply to the parent
  f.runTo(SETTLE_CEILING_MS + 2 * MIN);
  const [parent] = await f.decisions();
  assert.equal((await f.outcomes()).find((o) => o.requestId === parent.requestId).outcome, "unsettled_at_ceiling");
});

for (const [label, attemptAt] of [["before the child's reply", 7 * SEC], ["after the child's reply, inside the grace", 9 * SEC]]) {
  test(`a parent run that is still live (model attempt ${label}) and calls a model after a child reply settles model_call, never pre-settled`, async (t) => {
    const f = await fixture(t);
    await f.route({ prompt: "plan and write" }, PARENT);
    f.at(500); await f.route({ prompt: "sub-agent" }, CHILD);
    if (attemptAt < 8 * SEC) { f.at(attemptAt); f.requestCorrelation.noteAttempt({ runId: PARENT.runId }, PARENT); }
    f.at(8 * SEC); f.requestCorrelation.endRun({ kind: "final", runId: CHILD.runId, sessionKey: PARENT.sessionKey }, {});
    if (attemptAt > 8 * SEC) { f.at(attemptAt); f.requestCorrelation.noteAttempt({ runId: PARENT.runId }, PARENT); }
    f.runTo(30 * MIN);                                                           // a long call: no row for 30 minutes
    const [parent, child] = await f.decisions();
    assert.equal((await f.outcomes()).some((o) => o.requestId === parent.requestId), false, "a live run is not pre-settled");
    await f.observer.handler({ provider: "google", model: "gemini-3.5-flash", runId: PARENT.runId, usage: { input: 10, output: 5 } }, PARENT);
    f.runTo(SETTLE_CEILING_MS + 10 * MIN);
    const { outcomes, decisions } = await assertStrictGate(f);
    assert.equal(decisions.length, 2, "no forked record: the call belongs to the waiting parent decision");
    assert.equal(outcomes.find((o) => o.requestId === parent.requestId).outcome, "model_call");
    const childLine = outcomes.find((o) => o.requestId === child.requestId);
    assert.deepEqual([childLine.outcome, childLine.settleReason], ["no_model_call", "run_ended"], "the child's own run ended with its final reply (rc.3 path)");
  });
}

test("a routing hook of the parent run inside the grace also cancels a reply-only end", async (t) => {
  const f = await fixture(t);
  await f.route({ prompt: "q" }, PARENT);
  f.at(8 * SEC); f.requestCorrelation.endRun({ kind: "final", sessionKey: PARENT.sessionKey }, {});
  f.at(20 * SEC); f.requestCorrelation.noteHook({}, PARENT);
  f.runTo(30 * MIN);
  assert.deepEqual(await f.outcomes(), []);
});

test("a final reply of another session, or a block reply, never ends a waiting decision", async (t) => {
  const f = await fixture(t);
  await f.route({ prompt: "q" }, PARENT);
  f.at(5 * SEC); f.requestCorrelation.endRun({ kind: "final", sessionKey: "agent:main:telegram:direct:other" }, {});
  f.requestCorrelation.endRun({ kind: "block", sessionKey: PARENT.sessionKey }, {});
  f.runTo(30 * MIN);
  assert.deepEqual(await f.outcomes(), []);
});

test("identities do not stay reachable forever: a waiting decision's entry goes after the ceiling plus the TTL, a settled one after the TTL", async (t) => {
  const ttlMs = 60 * MIN;
  const f = await fixture(t, { ttlMs });
  await f.route({ prompt: "idle" }, { ...PARENT, runId: "run-idle" });
  f.at(1); await f.route({ prompt: "answered" }, { ...PARENT, runId: "run-done" });
  f.at(2 * SEC); await f.observer.handler({ provider: "google", model: "gemini-3.5-flash", runId: "run-done", usage: { input: 1, output: 1 } }, { ...PARENT, runId: "run-done" });
  f.runTo(SETTLE_CEILING_MS + MIN);
  assert.equal(f.requestCorrelation.pendingCount(), 0);
  f.runTo(SETTLE_CEILING_MS + ttlMs + MIN);
  f.requestCorrelation.remember({ requestId: "tl-probe" }, {}, { ...PARENT, runId: "run-probe" });   // remember() prunes
  assert.equal(f.requestCorrelation.peek({}, { ...PARENT, runId: "run-idle" }).requestId, null);
  assert.equal(f.requestCorrelation.peek({}, { ...PARENT, runId: "run-done" }).requestId, null);
});

test("wiring: llm_input feeds the correlation, and a child-answered turn settles run_ended through the real hooks", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "tl-child-wire-"));
  const now = { t: 1_800_000_000_000 };
  const hooks = new Map();
  const api = { config: { agents: { defaults: { model: "google/gemini-3.5-flash", models: { "google/gemini-3.5-flash": {}, "xai/grok-4.3": {} } } }, plugins: { entries: { togglelogic: { hooks: { allowConversationAccess: true } } } } },
    logger: { warn() {}, info() {} }, on(name, handler) { hooks.set(name, [...(hooks.get(name) ?? []), handler]); } };
  const routingPath = path.join(dir, "routing.jsonl");
  const raw = { mode: "passthrough", features: { routing: { enabled: true } }, logging: { enabled: true, path: routingPath }, audit: { path: path.join(dir, "audit.jsonl") },
    costVisibility: { events: { path: path.join(dir, "events.jsonl") } } };
  registerCapabilities({ api, config: normalizeConfig(raw), version: "wire-test", fallbackLogger: api.logger, audit: { emit() {} }, clock: () => now.t });
  assert.equal(hooks.get("llm_input")?.length, 1, "request correlation observes the model attempt");
  const resolve = hooks.get("before_model_resolve")[0];
  await resolve({ prompt: "summarise this video" }, { ...PARENT, trigger: "user" });
  now.t += 8 * SEC;
  for (const h of hooks.get("reply_payload_sending")) h({ payload: { text: "summary" }, kind: "final", sessionKey: PARENT.sessionKey }, { channelId: "telegram" });
  now.t += RUN_END_GRACE_MS + SEC;
  await resolve({ prompt: "next turn" }, { ...PARENT, runId: "run-next", trigger: "user" });   // a decision sweeps
  let lines = [];
  for (let i = 0; i < 50; i++) {
    lines = readFileSync(outcomePathFor(routingPath), { encoding: "utf8", flag: "a+" }).trim().split("\n").filter(Boolean).map(JSON.parse);
    if (lines.length) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(lines.length, 1);
  assert.equal(lines[0].outcome, "no_model_call");
  assert.equal(lines[0].settleReason, "run_ended");
});
