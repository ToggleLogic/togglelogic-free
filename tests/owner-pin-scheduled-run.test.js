/*
 * ToggleLogic (Free Tier) — owner pins are not applied to scheduled (cron) runs (node --test, no deps).
 * (c) 2026 Motherboard, Inc. Source-available under the ToggleLogic Free-Tier
 * License (see LICENSE); all rights reserved.
 * PATENT PENDING.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeConfig } from "../src/config/normalize.js";
import { createDecisionCore, DECISION_API_VERSION, OWNER_PIN_SKIPPED_SCHEDULED_RUN } from "../src/core/decide.js";

const HAIKU = "anthropic/claude-haiku-4-5";
const SONNET = "anthropic/claude-sonnet-4-6";
const FLASH = "google/gemini-3.5-flash";
const OPUS = "anthropic/claude-opus-4-8";
const FAR = Date.now() + 86_400_000;

function core(pins, { configuredRoutes = { default: FLASH } } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tl-pins-cron-"));
  const p = path.join(dir, "owner_model_override.json");
  fs.writeFileSync(p, JSON.stringify({ schema: "togglelogic-owner-pins/v2", pins }));
  const policy = normalizeConfig({ mode: "configured", configuredRoutes, ownerOverride: { enabled: true, statePath: p } });
  return createDecisionCore({ policy, services: { seam: { status: () => "absent", classify: async () => null } }, version: "pins-cron-test" });
}
const allPin = { all: { active: true, model_ref: SONNET, set_by: "togglelogic-pin", set_at_ms: 1, expires_at_ms: FAR } };
const taskPin = { "task:inbox-review": { active: true, model_ref: OPUS, set_by: "togglelogic-pin", set_at_ms: 1 } };
const request = (context) => ({
  apiVersion: DECISION_API_VERSION, requestId: "r1", agent: "main", defaultRef: HAIKU,
  requested: { ref: HAIKU, provider: "anthropic", model: "claude-haiku-4-5", source: "default" },
  candidates: [HAIKU, SONNET, FLASH, OPUS], fallbacks: [SONNET], host: { event: {}, context },
});
const record = () => ({ requestId: "r1", selectedModel: null, selectedProvider: null, selectionReason: "passthrough", selectionDetails: {}, mode: null });

test("(a) a cron run with an all-tasks pin: the pin is not applied and the record carries the typed reason", async () => {
  const decision = record();
  const res = await core(allPin).decide(request({ trigger: "cron", jobId: "job-1" }), { decision });
  assert.equal(res.reason, "configured", "falls through to the configured route as if no pin existed");
  assert.equal(res.decision.ref, FLASH);
  assert.equal(res.pins.all.status, "not_applied");
  assert.equal(res.pins.all.reason, OWNER_PIN_SKIPPED_SCHEDULED_RUN);
  assert.equal(OWNER_PIN_SKIPPED_SCHEDULED_RUN, "owner_pin_skipped_scheduled_run");
  assert.deepEqual(decision.ownerPinSkipped, { reason: "owner_pin_skipped_scheduled_run", trigger: "cron", pins: [{ scope: "all", pinned_ref: SONNET }] });
  assert.equal(decision.pins.all.reason, OWNER_PIN_SKIPPED_SCHEDULED_RUN, "the routing record's pins block names the skip");
});

test("(b) a cron run with a task pin (and an all pin): neither is applied, both are named", async () => {
  const decision = record();
  const res = await core({ ...allPin, ...taskPin }).decide(request({ trigger: "cron", taskType: "inbox-review" }), { decision });
  assert.equal(res.reason, "configured");
  assert.equal(res.decision.ref, FLASH);
  assert.equal(res.pins.task.reason, OWNER_PIN_SKIPPED_SCHEDULED_RUN);
  assert.equal(res.pins.all.reason, OWNER_PIN_SKIPPED_SCHEDULED_RUN);
  assert.deepEqual(decision.ownerPinSkipped.pins, [{ scope: "task:inbox-review", pinned_ref: OPUS }, { scope: "all", pinned_ref: SONNET }]);
});

test("(c) the same pins on a user turn (and a turn with no trigger) apply as before", async () => {
  for (const context of [{ trigger: "user" }, {}]) {
    const decision = record();
    const res = await core(allPin).decide(request(context), { decision });
    assert.equal(res.reason, "owner_override");
    assert.equal(res.decision.ref, SONNET);
    assert.equal(res.pins.all.status, "applied");
    assert.equal(decision.ownerPinSkipped, undefined);
    const task = await core({ ...allPin, ...taskPin }).decide(request({ ...context, taskType: "inbox-review" }), { decision: record() });
    assert.equal(task.reason, "task_pin");
    assert.equal(task.decision.ref, OPUS);
  }
});

test("(d) heartbeat, event, manual and other triggers are unchanged: the pin applies", async () => {
  for (const trigger of ["heartbeat", "event", "manual", "memory", "overflow"]) {
    const decision = record();
    const res = await core(allPin).decide(request({ trigger, jobId: trigger === "event" ? "hook-job" : undefined }), { decision });
    assert.equal(res.reason, "owner_override", trigger);
    assert.equal(res.decision.ref, SONNET, trigger);
    assert.equal(decision.ownerPinSkipped, undefined, trigger);
  }
});

test("a cron run with no applicable pin carries no skip field; an expired pin keeps its own reason", async () => {
  const none = record();
  await core({}).decide(request({ trigger: "cron" }), { decision: none });
  assert.equal(none.ownerPinSkipped, undefined);
  const expired = record();
  const res = await core({ all: { ...allPin.all, expires_at_ms: 2 } }).decide(request({ trigger: "cron" }), { decision: expired });
  assert.equal(res.pins.all.reason, "expired");
  assert.equal(expired.ownerPinSkipped, undefined);
});
