/*
 * ToggleLogic (Free Tier) — owner-pin task lifetime: a pin lasts for one task (node --test, no deps).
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
import { createPinLifetime, effectiveLifetime, isSubagentSession, END_GRACE_MS, PIN_RELEASED_PRIOR } from "../src/routing/pin-lifetime.js";
import { createPinReleaseNotifier, createOwnerOverrideAskHandler } from "../src/adapters/openclaw/owner-override-ask.js";
import { registerCapabilities } from "../src/capabilities.js";
import { run as pinCli } from "../bin/togglelogic-pin.js";

const HAIKU = "anthropic/claude-haiku-4-5";
const SONNET = "anthropic/claude-sonnet-4-6";
const OPUS = "anthropic/claude-opus-4-8";
const FAR = Date.now() + 7 * 86_400_000;
const SESSION = "agent:main:telegram:direct:owner";
const MIN = 60_000;

// Write the consumer's pin file with a distinct mtime each time, so the
// resolver's mtime cache always sees a rewrite.
let mtimeStep = 0;
function writePins(file, pins) {
  fs.writeFileSync(file, JSON.stringify({ schema: "togglelogic-owner-pins/v2", pins }));
  const t = new Date(Date.now() + (++mtimeStep) * 1000);
  fs.utimesSync(file, t, t);
}

// A decision core with a fake licensed seam (counts its calls), a fake clock,
// a fake audit sink and a fake consumer notify.
function harness({ pins, defaultPinLifetime, dir = fs.mkdtempSync(path.join(os.tmpdir(), "tl-pin-life-")), instanceId = "proc-a", start = Date.now(), notifyOn = true } = {}) {
  const pinPath = path.join(dir, "owner_model_override.json");
  const lifePath = path.join(dir, "owner_pin_lifetime.json");
  if (pins) writePins(pinPath, pins);
  const policy = normalizeConfig({ mode: "auto", ownerOverride: { enabled: true, statePath: pinPath, lifetimeStatePath: lifePath,
    ...(defaultPinLifetime ? { defaultPinLifetime } : {}) } });
  const now = { t: start };
  const clock = () => now.t;
  const audit = { events: [], emit(e) { this.events.push(e); } };
  const notes = [];
  const life = createPinLifetime({ ownerOverride: policy.ownerOverride, clock, audit, instanceId, notify: notifyOn ? (p) => notes.push(p) : null });
  const seam = { calls: 0, status: () => "available", classify: async () => { seam.calls++; return { modelOverride: "claude-haiku-4-5", providerOverride: "anthropic" }; } };
  const core = createDecisionCore({ policy, services: { seam, audit, pinLifetime: life }, version: "life-test" });
  let n = 0;
  async function decide(context, { label } = {}) {
    const decision = { requestId: `r${++n}`, selectedModel: null, selectedProvider: null, selectionReason: "passthrough", selectionDetails: {}, mode: null };
    const request = { apiVersion: DECISION_API_VERSION, requestId: decision.requestId, agent: "main", defaultRef: HAIKU,
      requested: { ref: HAIKU, provider: "anthropic", model: "claude-haiku-4-5", source: "default" },
      candidates: [HAIKU, SONNET, OPUS], fallbacks: [], host: { event: {}, context: { ...context, ...(label ? { taskType: label } : {}) } } };
    const res = await core.decide(request, { decision });
    return { res, decision };
  }
  const released = () => audit.events.filter((e) => e.event === "owner_pin_released");
  return { dir, pinPath, lifePath, policy, now, clock, audit, notes, life, seam, decide, released };
}
const owner = (runId, extra = {}) => ({ trigger: "user", runId, sessionKey: SESSION, ...extra });
const allPin = (extra = {}) => ({ all: { active: true, model_ref: SONNET, set_by: "togglelogic-pin", expires_at_ms: FAR, ...extra } });

test("helpers: lifetime default, unknown value, sub-agent session form", () => {
  assert.equal(effectiveLifetime(undefined, "sticky"), "sticky");
  assert.equal(effectiveLifetime(undefined, "task"), "task");
  assert.equal(effectiveLifetime("sticky", "task"), "sticky");
  assert.equal(effectiveLifetime("forever", "sticky"), "task", "an unknown value never makes a pin last longer");
  assert.equal(isSubagentSession("agent:main:subagent:1a2b"), true);
  assert.equal(isSubagentSession("subagent:1a2b"), true);
  assert.equal(isSubagentSession(SESSION), false);
});

test("pin set -> next owner run uses the pinned model -> final reply -> the following run routes by normal precedence", async () => {
  const start = Date.now();
  const h = harness({ pins: allPin({ set_at_ms: start, lifetime: "task" }), start });
  h.now.t += 5_000;
  const first = await h.decide(owner("run-1"));
  assert.equal(first.res.reason, "owner_override");
  assert.equal(first.res.decision.ref, SONNET);
  assert.equal(h.seam.calls, 0, "the pin tier won; the seam was not asked");
  h.now.t += 30_000;
  h.life.observeReply({ kind: "block", runId: "run-1", sessionKey: SESSION }, {});
  assert.equal(h.released().length, 0, "a streamed block is not the final reply");
  h.life.observeReply({ kind: "final", runId: "run-1", sessionKey: SESSION }, { channelId: "telegram" });
  assert.equal(h.released().length, 1);
  assert.deepEqual(h.released()[0].details, { scope: "all", model_ref: SONNET, set_at_ms: start, reason: "task_complete" });
  h.now.t += 60_000;
  const next = await h.decide(owner("run-2"));
  assert.equal(h.seam.calls, 1, "the licensed seam made the decision");
  assert.equal(next.res.decision.ref, HAIKU);
  assert.notEqual(next.res.reason, "owner_override");
  assert.equal(next.res.pins.all.status, "not_applied");
  assert.equal(next.res.pins.all.reason, "pin_released");
  assert.deepEqual(next.decision.pinReleasedPrior, { note: PIN_RELEASED_PRIOR, pins: [{ scope: "all", set_at_ms: start, reason: "task_complete" }] });
  assert.equal(PIN_RELEASED_PRIOR, "pin_released_prior");
  // The consumer's pin file is never written by Free.
  assert.equal(JSON.parse(fs.readFileSync(h.pinPath, "utf8")).pins.all.active, true);
  const state = JSON.parse(fs.readFileSync(h.lifePath, "utf8"));
  assert.equal(state.records[`all@${start}`].state, "released");
});

test("fallback attempts of the covered run keep the pin; a sub-agent run it starts inherits; another session does not", async () => {
  const start = Date.now();
  const h = harness({ pins: allPin({ set_at_ms: start, lifetime: "task" }), start });
  assert.equal((await h.decide(owner("run-1"))).res.reason, "owner_override");
  assert.equal((await h.decide(owner("run-1"))).res.reason, "owner_override", "the same run re-resolves for the same model (a retry of the pinned attempt)");
  const child = await h.decide({ trigger: "user", runId: "child-1", sessionKey: "agent:main:subagent:abc" });
  assert.equal(child.res.reason, "owner_override", "a sub-agent run started while the task is open inherits the pin");
  const other = await h.decide(owner("run-x", { sessionKey: "agent:main:slack:direct:someone" }));
  assert.notEqual(other.res.reason, "owner_override");
  assert.equal(other.res.pins.all.reason, "bound_to_other_run");
  assert.equal(h.released().length, 0);
});

test("a task:<label> pin is released after its labelled run only", async () => {
  const start = Date.now();
  const h = harness({ pins: { "task:inbox-review": { active: true, model_ref: OPUS, set_by: "togglelogic-pin", set_at_ms: start, lifetime: "task" } }, start });
  const unlabelled = await h.decide(owner("run-0"));
  assert.notEqual(unlabelled.res.reason, "task_pin", "an unlabelled run never takes a task pin");
  const labelled = await h.decide(owner("run-1"), { label: "inbox-review" });
  assert.equal(labelled.res.reason, "task_pin");
  assert.equal(labelled.res.decision.ref, OPUS);
  h.life.observeReply({ kind: "final", runId: "run-0", sessionKey: SESSION }, {});
  assert.equal(h.released().length, 0, "another run's final reply does not end this task");
  h.life.observeReply({ kind: "final", runId: "run-1", sessionKey: SESSION }, {});
  assert.equal(h.released().length, 1);
  assert.equal(h.released()[0].details.scope, "task:inbox-review");
  const again = await h.decide(owner("run-2"), { label: "inbox-review" });
  assert.notEqual(again.res.reason, "task_pin");
  assert.equal(again.res.pins.task.reason, "pin_released");
});

test("a sticky pin is unchanged: still applied after a final reply, no release", async () => {
  const start = Date.now();
  const h = harness({ pins: allPin({ set_at_ms: start, lifetime: "sticky" }), defaultPinLifetime: "task", start });
  assert.equal((await h.decide(owner("run-1"))).res.reason, "owner_override");
  h.life.observeReply({ kind: "final", runId: "run-1" }, {});
  h.now.t += 120 * MIN; h.life.sweep();
  const next = await h.decide(owner("run-2"));
  assert.equal(next.res.reason, "owner_override");
  assert.equal(next.decision.pinReleasedPrior, undefined);
  assert.equal(h.released().length, 0);
  assert.equal(h.notes.length, 0);
});

test("lifetime absent + default sticky = the 2.4.x behaviour", async () => {
  const start = Date.now();
  const h = harness({ pins: allPin({ set_at_ms: start }), start });
  assert.equal(h.policy.ownerOverride.defaultPinLifetime, "sticky", "the public default is sticky");
  for (const run of ["run-1", "run-2", "run-3"]) {
    const { res } = await h.decide(owner(run));
    assert.equal(res.reason, "owner_override");
    h.life.observeReply({ kind: "final", runId: run }, {});
    h.now.t += 45 * MIN; h.life.sweep();
  }
  assert.equal(h.released().length, 0);
  assert.equal(fs.existsSync(h.lifePath), false, "no lifetime state is written for sticky pins");
});

test("lifetime absent + default task = released after the task", async () => {
  const start = Date.now();
  const h = harness({ pins: allPin({ set_at_ms: start }), defaultPinLifetime: "task", start });
  assert.equal((await h.decide(owner("run-1"))).res.reason, "owner_override");
  h.life.observeReply({ kind: "final", runId: "run-1" }, {});
  assert.equal(h.released()[0].details.reason, "task_complete");
  assert.notEqual((await h.decide(owner("run-2"))).res.reason, "owner_override");
});

test("run error or abort -> released task_failed (by the sweep after the grace, or at the next owner run)", async () => {
  const start = Date.now();
  const h = harness({ pins: allPin({ set_at_ms: start, lifetime: "task" }), start });
  await h.decide(owner("run-1"));
  h.life.observeOutput({ runId: "run-1", lastAssistant: { stopReason: "error" } }, {});
  h.now.t += END_GRACE_MS - 1; h.life.sweep();
  assert.equal(h.released().length, 0, "inside the grace a fallback attempt may still follow");
  h.now.t += 2; h.life.sweep();
  assert.equal(h.released().length, 1);
  assert.equal(h.released()[0].details.reason, "task_failed");
  assert.equal(h.released()[0].details.detail, "run_error");

  const h2 = harness({ pins: allPin({ set_at_ms: start, lifetime: "task" }), start });
  await h2.decide(owner("run-1"));
  h2.life.observeOutput({ runId: "run-1", lastAssistant: { stopReason: "aborted" } }, {});
  h2.now.t += 10_000;
  const next = await h2.decide(owner("run-2"));
  assert.notEqual(next.res.reason, "owner_override", "the next owner run is routed as if no pin existed");
  assert.equal(h2.released()[0].details.reason, "task_failed");
  assert.equal(next.decision.pinReleasedPrior.pins[0].reason, "task_failed");

  // A fallback attempt of the same run cancels the pending release.
  const h3 = harness({ pins: allPin({ set_at_ms: start, lifetime: "task" }), start });
  await h3.decide(owner("run-1"));
  h3.life.observeOutput({ runId: "run-1", lastAssistant: { stopReason: "error" } }, {});
  assert.equal((await h3.decide(owner("run-1"))).res.reason, "owner_override");
  h3.now.t += END_GRACE_MS + 1; h3.life.sweep();
  assert.equal(h3.released().length, 0);
});

test("a run that ends cleanly with no reply is released task_complete (ended_without_reply)", async () => {
  const start = Date.now();
  const h = harness({ pins: allPin({ set_at_ms: start, lifetime: "task" }), start });
  await h.decide(owner("run-1"));
  h.life.observeOutput({ runId: "run-1", lastAssistant: { stopReason: "stop" } }, {});
  h.now.t += END_GRACE_MS; h.life.sweep();
  assert.deepEqual(h.released()[0].details, { scope: "all", model_ref: SONNET, set_at_ms: start, reason: "task_complete", detail: "ended_without_reply" });
});

test("no owner run within the window -> lapsed (sweep, or the next decision)", async () => {
  const start = Date.now();
  const h = harness({ pins: allPin({ set_at_ms: start, lifetime: "task" }), start });
  h.now.t += 29 * MIN; h.life.sweep();
  assert.equal(h.released().length, 0);
  h.now.t += 2 * MIN; h.life.sweep();
  assert.equal(h.released().length, 1);
  assert.equal(h.released()[0].details.reason, "lapsed");
  assert.notEqual((await h.decide(owner("run-1"))).res.reason, "owner_override");

  const h2 = harness({ pins: allPin({ set_at_ms: start, lifetime: "task" }), start });
  h2.now.t += 31 * MIN;
  const late = await h2.decide(owner("run-1"));
  assert.notEqual(late.res.reason, "owner_override");
  assert.equal(late.decision.pinReleasedPrior.pins[0].reason, "lapsed");
  assert.equal(h2.released().length, 1);
});

test("a gateway restart mid-task -> released task_failed at the next owner run; unreadable state also releases", async () => {
  const start = Date.now();
  const h = harness({ pins: allPin({ set_at_ms: start, lifetime: "task" }), start, instanceId: "before-restart" });
  assert.equal((await h.decide(owner("run-1"))).res.reason, "owner_override");
  // A new process (new instance id) over the same files.
  const after = harness({ dir: h.dir, start: h.now.t + 20_000, instanceId: "after-restart" });
  const heartbeat = await after.decide({ trigger: "heartbeat", sessionKey: SESSION });
  assert.notEqual(heartbeat.res.reason, "owner_override");
  assert.equal(after.released().length, 0, "only an owner run start releases");
  const next = await after.decide(owner("run-2"));
  assert.notEqual(next.res.reason, "owner_override");
  assert.deepEqual(after.released()[0].details, { scope: "all", model_ref: SONNET, set_at_ms: start, reason: "task_failed", detail: "gateway_restart" });

  const h2 = harness({ pins: allPin({ set_at_ms: start, lifetime: "task" }), start });
  fs.writeFileSync(h2.lifePath, "{not json");
  const res = await h2.decide(owner("run-1"));
  assert.notEqual(res.res.reason, "owner_override", "cannot tell -> released, never kept");
  assert.equal(h2.released()[0].details.detail, "state_unreadable");
});

test("a NEW pin (new set_at_ms) after a release applies normally", async () => {
  const start = Date.now();
  const h = harness({ pins: allPin({ set_at_ms: start, lifetime: "task" }), start });
  await h.decide(owner("run-1"));
  h.life.observeReply({ kind: "final", runId: "run-1" }, {});
  assert.notEqual((await h.decide(owner("run-2"))).res.reason, "owner_override");
  h.now.t += 60_000;
  writePins(h.pinPath, { all: { active: true, model_ref: OPUS, set_by: "togglelogic-pin", set_at_ms: h.now.t, expires_at_ms: FAR, lifetime: "task" } });
  const fresh = await h.decide(owner("run-3"));
  assert.equal(fresh.res.reason, "owner_override");
  assert.equal(fresh.res.decision.ref, OPUS);
  assert.equal(fresh.decision.pinReleasedPrior, undefined);
});

test("R1: a cron run with a task-lifetime pin neither takes nor consumes it", async () => {
  const start = Date.now();
  const h = harness({ pins: allPin({ set_at_ms: start, lifetime: "task" }), start });
  const cron = await h.decide({ trigger: "cron", jobId: "job-1", runId: "cron-run", sessionKey: "agent:main:cron:job-1" });
  assert.equal(cron.res.pins.all.reason, OWNER_PIN_SKIPPED_SCHEDULED_RUN);
  assert.equal(cron.decision.ownerPinSkipped.reason, OWNER_PIN_SKIPPED_SCHEDULED_RUN);
  h.life.observeReply({ kind: "final", runId: "cron-run" }, {});
  h.life.observeOutput({ runId: "cron-run", lastAssistant: { stopReason: "error" } }, {});
  const ownerRun = await h.decide(owner("run-1"));
  assert.equal(ownerRun.res.reason, "owner_override", "the owner's task still gets the pin");
  assert.equal(h.released().length, 0);
});

test("a heartbeat run neither takes a waiting task pin nor uses it", async () => {
  const start = Date.now();
  const h = harness({ pins: allPin({ set_at_ms: start, lifetime: "task" }), start });
  const hb = await h.decide({ trigger: "heartbeat", runId: "hb-1", sessionKey: SESSION });
  assert.notEqual(hb.res.reason, "owner_override");
  assert.equal(hb.res.pins.all.reason, "awaiting_owner_run");
  assert.equal((await h.decide(owner("run-1"))).res.reason, "owner_override");
});

test("a pin carrying session_key is taken only by an owner run in that session", async () => {
  const start = Date.now();
  const h = harness({ pins: allPin({ set_at_ms: start, lifetime: "task", session_key: SESSION }), start });
  const elsewhere = await h.decide(owner("run-0", { sessionKey: "agent:main:slack:direct:other" }));
  assert.equal(elsewhere.res.pins.all.reason, "awaiting_owner_run");
  assert.equal((await h.decide(owner("run-1"))).res.reason, "owner_override");
});

test("exactly one owner_pin_released audit event and at most one consumer notify per pin", async () => {
  const start = Date.now();
  const h = harness({ pins: allPin({ set_at_ms: start, lifetime: "task" }), start });
  await h.decide(owner("run-1"));
  h.life.observeOutput({ runId: "run-1", lastAssistant: { stopReason: "stop" } }, {});
  for (let i = 0; i < 3; i++) h.life.observeReply({ kind: "final", runId: "run-1" }, {});
  h.now.t += 60 * MIN;
  for (let i = 0; i < 3; i++) { h.life.sweep(); await h.decide(owner(`later-${i}`)); }
  assert.equal(h.released().length, 1);
  assert.equal(h.notes.length, 1);
  assert.deepEqual(h.notes[0], { reason: "pin_released", release_reason: "task_complete", scope: "all", model_ref: SONNET, set_at_ms: start });
  assert.equal("override_model" in h.notes[0], false, "a switch-back-only consumer ignores the notify");
  // A second process over the same state does not release (or notify) again.
  const other = harness({ dir: h.dir, start: h.now.t, instanceId: "proc-b" });
  other.life.sweep(); await other.decide(owner("other-1"));
  assert.equal(other.released().length, 0);
  assert.equal(other.notes.length, 0);
});

test("the consumer notify runs only when the ask is enabled, with the release facts on stdin", () => {
  const spawned = [];
  const spawnFn = (cmd, args) => {
    const child = { on() {}, stdin: { data: "", write(d) { this.data += d; }, end() { spawned.push({ cmd, args, payload: JSON.parse(this.data) }); } } };
    return child;
  };
  const off = createPinReleaseNotifier({ config: normalizeConfig({ ownerOverride: { enabled: true } }), spawnFn });
  assert.equal(off, null);
  const cfg = normalizeConfig({ ownerOverride: { enabled: true, askConsumer: "/opt/consumer.py", askInterpreter: "/usr/bin/python3" }, features: { ownerOverrideAsk: { enabled: true } } });
  const notify = createPinReleaseNotifier({ config: cfg, spawnFn });
  notify({ reason: "pin_released", release_reason: "lapsed", scope: "all", model_ref: SONNET, set_at_ms: 1 });
  assert.deepEqual(spawned, [{ cmd: "/usr/bin/python3", args: ["/opt/consumer.py"], payload: { reason: "pin_released", release_reason: "lapsed", scope: "all", model_ref: SONNET, set_at_ms: 1 } }]);
});

test("the switch-back ask is not sent for a task-lifetime pin; a sticky pin still gets it", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tl-pin-ask-"));
  const pinPath = path.join(dir, "pins.json");
  const consumer = path.join(dir, "consumer.sh");
  const out = path.join(dir, "asked.txt");
  fs.writeFileSync(consumer, `cat >> "${out}"\n`);
  const content = "x".repeat(120);
  for (const [lifetime, expectAsk] of [["task", false], ["sticky", true]]) {
    writePins(pinPath, allPin({ set_at_ms: Date.now(), lifetime }));
    const config = normalizeConfig({ ownerOverride: { enabled: true, statePath: pinPath, askConsumer: consumer, askInterpreter: "/bin/sh" }, features: { ownerOverrideAsk: { enabled: true } } });
    fs.rmSync(out, { force: true });
    await createOwnerOverrideAskHandler({ config })({ content }, { channelId: "telegram" });
    for (let i = 0; i < 50 && expectAsk && !fs.existsSync(out); i++) await new Promise((r) => setTimeout(r, 20));
    if (!expectAsk) await new Promise((r) => setTimeout(r, 100));
    assert.equal(fs.existsSync(out), expectAsk, lifetime);
  }
});

test("wiring: through the real interceptor, the final reply releases the pin and the next turn routes normally", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tl-pin-wire-"));
  const pinPath = path.join(dir, "pins.json");
  const now = { t: Date.now() };
  writePins(pinPath, allPin({ set_at_ms: now.t, lifetime: "task" }));
  const hooks = new Map(); const audit = [];
  const api = { config: { agents: { defaults: { model: HAIKU, models: { [HAIKU]: {}, [SONNET]: {} } } }, plugins: { entries: { togglelogic: { hooks: { allowConversationAccess: true } } } } },
    logger: { warn() {} }, on(name, handler) { hooks.set(name, [...(hooks.get(name) ?? []), handler]); } };
  const raw = { mode: "configured", configuredRoutes: { default: HAIKU }, features: { routing: { enabled: true } },
    ownerOverride: { enabled: true, statePath: pinPath, lifetimeStatePath: path.join(dir, "life.json") },
    logging: { enabled: false, path: path.join(dir, "routing.jsonl") }, audit: { path: path.join(dir, "audit.jsonl") } };
  registerCapabilities({ api, config: normalizeConfig(raw), version: "wire-test", fallbackLogger: api.logger, audit: { emit(row) { audit.push(row); } }, clock: () => now.t });
  assert.equal(hooks.get("reply_payload_sending")?.length, 2, "pin lifetime and request correlation each observe the final reply");
  const resolve = hooks.get("before_model_resolve")[0];
  const ctx = (runId) => ({ trigger: "user", runId, sessionKey: SESSION, agentId: "main", modelProviderId: "anthropic", modelId: "claude-haiku-4-5" });
  const first = await resolve({ prompt: "first task" }, ctx("wire-1"));
  assert.deepEqual(first, { modelOverride: "claude-sonnet-4-6", providerOverride: "anthropic" });
  for (const h of hooks.get("llm_output")) await h({ runId: "wire-1", lastAssistant: { stopReason: "stop" } }, ctx("wire-1"));
  const replyResults = hooks.get("reply_payload_sending").map((h) => h({ payload: { text: "done" }, kind: "final", runId: "wire-1", sessionKey: SESSION }, { channelId: "telegram", runId: "wire-1" }));
  assert.deepEqual(replyResults, [undefined, undefined], "the observers never change the reply");
  assert.equal(audit.filter((e) => e.event === "owner_pin_released").length, 1);
  now.t += 5_000;
  const second = await resolve({ prompt: "second task" }, ctx("wire-2"));
  assert.deepEqual(second, { modelOverride: "claude-haiku-4-5", providerOverride: "anthropic" }, "routes by the configured route");
});

test("togglelogic-pin set --lifetime writes the field; a bad value is refused", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tl-pin-cli-life-"));
  const config = path.join(dir, "config.json");
  const state = path.join(dir, "pins.json");
  fs.writeFileSync(config, JSON.stringify({ ownerOverride: { enabled: true, statePath: state } }));
  const out = []; const err = [];
  const io = { stdout: (l) => out.push(l), stderr: (l) => err.push(l), clock: () => 1_800_000_000_000 };
  assert.equal(await pinCli(["set", "--config", config, "--scope", "task:inbox-review", "--model", OPUS, "--lifetime", "task", "--session", SESSION], io), 0, err.join("\n"));
  const doc = JSON.parse(fs.readFileSync(state, "utf8"));
  assert.equal(doc.pins["task:inbox-review"].lifetime, "task");
  assert.equal(doc.pins["task:inbox-review"].session_key, SESSION);
  assert.match(out[0], /lifetime=task/);
  assert.equal(await pinCli(["set", "--config", config, "--scope", "task:inbox-review", "--model", OPUS, "--lifetime", "forever"], io), 1);
  assert.match(err.at(-1), /Invalid --lifetime/);
});
