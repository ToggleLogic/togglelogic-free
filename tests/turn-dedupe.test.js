/*
 * ToggleLogic (Free Tier) — one turn, one routing record: a reply-claim preflight after the model hook of the same run (node --test, no deps).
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

const hostConfig = { agents: { defaults: { model: { primary: "example/default-model" } } } };
const pricing = {
  async resolve(ref) { return { ref, provider: ref.split("/")[0], curated: true, priced: true, inputPerM: 1, outputPerM: 2 }; },
  costUsd() { return 0.00012; },
};

async function fixture(t, { mode = "passthrough", governedEscalation = null } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tl-turn-"));
  const config = normalizeConfig({ mode, costVisibility: { events: { path: path.join(dir, "events.jsonl") } } });
  const log = (name) => ({ enabled: true, path: path.join(dir, name), rotateSizeMb: 1 });
  const routing = createLogger(log("routing.jsonl"));
  const audit = createAuditLogger(log("audit.jsonl"));
  const cost = createLogger(log("cost.jsonl"));
  const requestCorrelation = createRequestCorrelation({ now: () => Date.now() });
  const observer = createCostObserver({ config, hostConfig, requestCorrelation, deps: { pricing, logger: cost } });
  t.after(async () => {
    await observer.flushBalances(); await observer.budgets.flush();
    await Promise.all([routing.flush(), audit.flush(), cost.flush(), observer.events.flush()]);
    await fs.rm(dir, { recursive: true, force: true });
  });
  const route = createInterceptor({ config, hostConfig, logger: routing, audit, version: "test", requestCorrelation,
    governedEscalation, seam: { status: () => "unavailable" } });
  const read = async () => { await routing.flush(); await routing.outcomes.flush(); return readRoutingWithOutcomes(routing.path); };
  const costRows = async () => { await observer.flushBalances(); await cost.flush(); return (await fs.readFile(cost.path, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map(JSON.parse).filter((r) => r.kind === "call"); };
  let tick; startSweepTimer([() => requestCorrelation.sweep(), () => route.sweep()], { setIntervalFn: (fn) => { tick = fn; return { unref() {} }; } });
  return { route, read, costRows, observer, requestCorrelation, tick: () => tick() };
}

async function later(ms, fn) {
  const realNow = Date.now; Date.now = () => realNow() + ms;
  try { return await fn(); } finally { Date.now = realNow; }
}

// 1 routing : 1 outcome : 1 cost, and nothing left pending after every window.
async function assertOneTurn(f, expectedReason) {
  await later(3_600_000, async () => { f.tick(); f.tick(); });
  const { records, duplicateOutcomes } = await f.read();
  assert.equal(duplicateOutcomes, 0, "never two outcomes for one id");
  assert.equal(records.length, 1, `one routing record, got ${records.map((r) => `${r.requestId}:${r.selectionReason}:${r.outcome}`).join(", ")}`);
  assert.equal(records[0].selectionReason, expectedReason);
  assert.equal(records[0].outcome, "model_call");
  assert.ok(!records[0].unconsumed);
  const rows = await f.costRows();
  assert.equal(rows.length, 1, "one cost row");
  assert.equal(rows[0].requestId, records[0].requestId);
  assert.equal(rows[0].supersededRequestIds, undefined);
  assert.equal(f.requestCorrelation.pendingCount(), 0, "no orphan pending decision");
}

// The exact live shape (OpenClaw 2026.11.4, `openclaw agent --model amazon-bedrock/us.amazon.ergo-1.0`):
// the run-entry model hook decides request_selection, the embedded attempt runs the
// reply-claim hook (preflight) for the same run 12 ms later, then the call is billed.
test("explicit-model turn: model hook then preflight 12 ms later in the same run yields 1 routing : 1 outcome : 1 cost", async (t) => {
  const f = await fixture(t);
  const ctx = { sessionKey: "agent:main:explicit-model", agentId: "main", runId: "run-ergo-1", modelProviderId: "amazon-bedrock", modelId: "us.amazon.ergo-1.0" };
  const out = await f.route({ prompt: "What is the capital of Australia?" }, ctx);
  assert.deepEqual(out, {}, "request selection keeps the requested model");
  const pre = await later(12, () => f.route.preflight({ prompt: "What is the capital of Australia?" }, ctx));
  assert.deepEqual(pre, { handled: false });
  await later(3_200, () => f.observer.handler({ provider: "amazon-bedrock", model: "us.amazon.ergo-1.0", usage: { input: 4, output: 115, cacheWrite: 23563 } }, ctx));
  await assertOneTurn(f, "request_selection");
});

test("the same shape on a host-default turn (passthrough) still yields one record", async (t) => {
  const f = await fixture(t);
  const ctx = { sessionKey: "agent:main:normal", agentId: "main", runId: "run-normal-1", modelProviderId: "example", modelId: "default-model" };
  await f.route({ prompt: "What is 6 x 7?" }, ctx);
  await later(30, () => f.route.preflight({ prompt: "What is 6 x 7?" }, ctx));
  await later(2_000, () => f.observer.handler({ provider: "example", model: "default-model", usage: { input: 10, output: 2 } }, ctx));
  await assertOneTurn(f, "passthrough");
});

test("a preflight whose prompt differs from the model hook's (host context prefix) is still not a second decision", async (t) => {
  const f = await fixture(t);
  const ctx = { sessionKey: "s", agentId: "main", runId: "run-ctx", modelProviderId: "amazon-bedrock", modelId: "us.amazon.ergo-1.0" };
  await f.route({ prompt: "[context] hello" }, ctx);
  await later(9_600, () => f.route.preflight({ prompt: "hello" }, ctx));
  await later(117_000, () => f.observer.handler({ provider: "amazon-bedrock", model: "us.amazon.ergo-1.0", usage: { input: 5, output: 5 } }, ctx));
  await assertOneTurn(f, "request_selection");
});

test("a preflight BEFORE the model hook (older host order) is still held and consumed: one record", async (t) => {
  const f = await fixture(t);
  const ctx = { sessionKey: "s", agentId: "main", runId: "run-old-order", modelProviderId: "amazon-bedrock", modelId: "us.amazon.ergo-1.0" };
  await f.route.preflight({ prompt: "hello" }, ctx);
  await later(12, () => f.route({ prompt: "hello" }, ctx));
  await later(1_000, () => f.observer.handler({ provider: "amazon-bedrock", model: "us.amazon.ergo-1.0", usage: { input: 5, output: 5 } }, ctx));
  await assertOneTurn(f, "request_selection");
});

test("another run's preflight in the same session still gets its own decision", async (t) => {
  const f = await fixture(t);
  const a = { sessionKey: "s", agentId: "main", runId: "run-a", modelProviderId: "amazon-bedrock", modelId: "us.amazon.ergo-1.0" };
  const b = { ...a, runId: "run-b" };
  await f.route({ prompt: "first" }, a);
  await later(10, () => f.route.preflight({ prompt: "second" }, b));
  const { records } = await f.read();
  assert.equal(records.length, 2, "a different run is a different turn");
});

test("an owner-approval invitation is still returned by a preflight after the model hook", async (t) => {
  const governedEscalation = { pendingInvitation: () => "Approve?", afterRouting: async () => null };
  const f = await fixture(t, { governedEscalation });
  const ctx = { sessionKey: "s", agentId: "main", runId: "run-inv", modelProviderId: "example", modelId: "default-model" };
  await f.route({ prompt: "hello" }, ctx);
  const pre = await later(12, () => f.route.preflight({ prompt: "hello" }, ctx));
  assert.equal(pre.handled, true);
  assert.equal(pre.reply.text, "Approve?");
  const { records } = await f.read();
  assert.equal(records.length, 1, "the invitation adds no routing record");
});
