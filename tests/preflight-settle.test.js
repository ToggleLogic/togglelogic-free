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

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tl-settle-"));
  const config = normalizeConfig({ mode: "passthrough", costVisibility: { events: { path: path.join(dir, "events.jsonl") } } });
  const log = (name) => ({ enabled: true, path: path.join(dir, name), rotateSizeMb: 1 });
  const routing = createLogger(log("routing.jsonl"));
  const audit = createAuditLogger(log("audit.jsonl"));
  t.after(async () => { await Promise.all([routing.flush(), audit.flush()]); await fs.rm(dir, { recursive: true, force: true }); });
  const route = createInterceptor({ config, logger: routing, audit, version: "test", requestCorrelation: createRequestCorrelation(),
    seam: { status: () => "unavailable" } });
  const records = async () => { await routing.flush(); await routing.outcomes.flush(); return (await readRoutingWithOutcomes(routing.path)).records; };
  return { route, records };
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
