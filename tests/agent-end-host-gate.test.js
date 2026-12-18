/*
 * ToggleLogic (Free Tier) — agent_end is observed only on hosts whose late post-turn hooks run in an open plugin scope (node --test, no deps).
 * (c) 2026 Motherboard, Inc. Source-available under the ToggleLogic Free-Tier
 * License (see LICENSE); all rights reserved.
 * PATENT PENDING.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { outcomePathFor } from "../src/routing/outcome-path.js";
import { RUN_END_GRACE_MS } from "../src/routing/request-correlation.js";
import { normalizeConfig } from "../src/config/normalize.js";
import { registerCapabilities, hostSupportsAgentEnd, AGENT_END_MIN_HOST_VERSION } from "../src/capabilities.js";

const SEC = 1_000;
const MIN = 60_000;
const CRON = { agentId: "main", sessionKey: "agent:main:cron:job-1:run:s-1", runId: "run-cron-1", trigger: "cron", jobId: "job-1", modelProviderId: "google", modelId: "gemini-3.5-flash" };
const cronFinishedError = { action: "finished", jobId: "job-1", status: "error", error: "credentials not configured for this provider", sessionKey: CRON.sessionKey, runId: "cron:job-1:1" };
const USER = { agentId: "main", sessionKey: "agent:main:chat:direct:owner", runId: "run-user-1", trigger: "user", modelProviderId: "google", modelId: "gemini-3.5-flash" };

// A fake host. Below AGENT_END_MIN_HOST_VERSION it behaves like the affected
// hosts: the plugin's scope is already closed when agent_end is delivered, so
// the host fails the call before the handler runs and logs an error line.
function fakeHost(version) {
  const hooks = new Map();
  const lines = { error: [], warn: [], info: [], debug: [] };
  const scopeClosed = !hostSupportsAgentEnd(version);
  const logger = Object.fromEntries(Object.keys(lines).map((level) => [level, (msg) => { lines[level].push(String(msg)); }]));
  const api = {
    config: { agents: { defaults: { model: { primary: "google/gemini-3.5-flash" }, models: { "google/gemini-3.5-flash": {}, "anthropic/claude-sonnet-4-6": {} } } },
      auth: { profiles: { "google:default": { provider: "google", mode: "api_key" } } }, plugins: { entries: { togglelogic: { hooks: { allowConversationAccess: true } } } } },
    ...(version === undefined ? {} : { runtime: { version } }),
    logger, on(name, handler) { hooks.set(name, [...(hooks.get(name) ?? []), handler]); },
  };
  const dispatch = (name, event, context) => {
    const results = [];
    for (const handler of hooks.get(name) ?? []) {
      if (name === "agent_end" && scopeClosed) { lines.error.push("[hooks] agent_end handler from togglelogic failed: Plugin invocation scope is closed"); continue; }
      try { results.push(handler(event, context)); } catch (error) { lines.error.push(`[hooks] ${name} handler from togglelogic failed: ${error?.message || error}`); }
    }
    return results;
  };
  return { api, hooks, lines, logger, dispatch };
}

function register(host, { now, settleCeilingMinutes } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "tl-agent-end-gate-"));
  const routingPath = path.join(dir, "routing.jsonl");
  const raw = { mode: "passthrough", workClasses: { writing: { route: ["family:anthropic/claude-sonnet"] } }, features: { routing: { enabled: true } },
    logging: { enabled: true, path: routingPath }, audit: { path: path.join(dir, "audit.jsonl") }, costVisibility: { events: { path: path.join(dir, "events.jsonl") } },
    ...(settleCeilingMinutes ? { routing: { settleCeilingMinutes } } : {}) };
  registerCapabilities({ api: host.api, config: normalizeConfig(raw), version: "gate-test", fallbackLogger: host.logger, audit: { emit() {} }, clock: () => now?.t ?? Date.now() });
  return routingPath;
}

async function readUntil(routingPath, done) {
  const read = (file) => readFileSync(file, { encoding: "utf8", flag: "a+" }).trim().split("\n").filter(Boolean).map(JSON.parse);
  let outcomes = []; let decisions = [];
  for (let i = 0; i < 50; i++) {
    outcomes = read(outcomePathFor(routingPath)); decisions = read(routingPath);
    if (done(outcomes, decisions)) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  return { outcomes, decisions };
}

test("hostSupportsAgentEnd: 2026.11.10 and later only; prereleases of the minimum, unknown and malformed versions count as older", () => {
  assert.equal(AGENT_END_MIN_HOST_VERSION, "2026.11.10");
  for (const v of ["2026.11.10", "2026.11.13", "2026.12.1", "2026.12.7", "2027.1.1", "v2026.11.10", "2026.11.11-beta.1"]) assert.equal(hostSupportsAgentEnd(v), true, v);
  for (const v of ["2026.11.4", "2026.11.9", "2026.10.2", "2026.9.9", "2026.11.10-beta.2", "", "unknown", null, undefined, 20261110]) assert.equal(hostSupportsAgentEnd(v), false, String(v));
});

test("an older host (2026.11.4): agent_end is not registered, one startup info line names the reason, and turns produce 0 error lines", () => {
  const host = fakeHost("2026.11.4");
  register(host);
  assert.equal(host.hooks.get("agent_end"), undefined, "agent_end not registered");
  assert.equal(host.hooks.get("cron_changed")?.length, 1, "the scheduled-run signal stays");
  const reason = host.lines.info.filter((l) => l.includes("agent_end"));
  assert.equal(reason.length, 1, "one info line");
  assert.match(reason[0], /OpenClaw 2026\.11\.4; needs 2026\.11\.10 or later/);
  for (let i = 0; i < 15; i++) host.dispatch("agent_end", { runId: `run-${i}`, success: true, messages: [] }, { ...USER, runId: `run-${i}` });
  host.dispatch("agent_end", { runId: "run-x", success: false, error: "refused", messages: [] }, USER);
  assert.deepEqual(host.lines.error, [], "0 error lines");
  assert.deepEqual(host.lines.warn.filter((l) => l.includes("agent_end")), [], "no warn line about agent_end");
});

test("a host that does not report its version is treated as older: not registered, info line, 0 error lines", () => {
  const host = fakeHost(undefined);
  register(host);
  assert.equal(host.hooks.get("agent_end"), undefined);
  assert.match(host.lines.info.find((l) => l.includes("agent_end")) ?? "", /version not reported/);
  host.dispatch("agent_end", { runId: "r", success: false, messages: [] }, USER);
  assert.deepEqual(host.lines.error, []);
});

test("a host at 2026.11.10 or later: agent_end is registered once, no reason line; the handler captures and returns without awaiting or throwing", () => {
  for (const version of ["2026.11.10", "2026.12.7"]) {
    const host = fakeHost(version);
    register(host);
    assert.equal(host.hooks.get("agent_end")?.length, 1, version);
    assert.equal(host.lines.info.some((l) => l.includes("agent_end")), false, version);
    const [result] = host.dispatch("agent_end", { runId: "run-ok", success: true, messages: [] }, USER);
    assert.equal(result, undefined, "returns nothing (no promise)");
    const hostile = { get success() { throw new Error("event no longer readable"); } };
    const [again] = host.dispatch("agent_end", hostile, USER);
    assert.equal(again, undefined);
    assert.deepEqual(host.lines.error, [], "a failing body is caught inside the handler");
    assert.equal(host.lines.debug.filter((l) => l.includes("agent_end observation skipped")).length, 1, "logged at debug only");
  }
});

test("older host: a scheduled run refused before any model call still settles run_error through cron_changed", async () => {
  const host = fakeHost("2026.11.4");
  const now = { t: 1_800_000_000_000 };
  const routingPath = register(host, { now });
  const override = await host.hooks.get("before_model_resolve")[0]({ prompt: "daily summary" }, { ...CRON, taskType: "writing" });
  assert.deepEqual(override, {}, "the scheduled run keeps its model");
  now.t += 30;
  host.dispatch("cron_changed", cronFinishedError, {});
  host.dispatch("agent_end", { runId: CRON.runId, success: false, error: "refused", messages: [] }, CRON);
  now.t += RUN_END_GRACE_MS + SEC;
  await host.hooks.get("before_model_resolve")[0]({ prompt: "next" }, { ...CRON, runId: "run-next", sessionKey: "agent:main:cron:job-1:run:s-2" });   // a decision sweeps
  const { outcomes, decisions } = await readUntil(routingPath, (o, d) => o.length && d.length >= 2);
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].requestId, decisions[0].requestId);
  assert.deepEqual([outcomes[0].outcome, outcomes[0].settleReason], ["no_model_call", "run_error"]);
  assert.deepEqual(host.lines.error, []);
});

test("older host: an interactive run that fails before any model call settles at the settle ceiling (no run_error signal there)", async () => {
  const host = fakeHost("2026.11.4");
  const now = { t: 1_800_000_000_000 };
  const routingPath = register(host, { now, settleCeilingMinutes: 10 });
  await host.hooks.get("before_model_resolve")[0]({ prompt: "q" }, USER);
  now.t += 5 * SEC;
  host.dispatch("agent_end", { runId: USER.runId, success: false, error: "refused", messages: [] }, USER);
  now.t += RUN_END_GRACE_MS + MIN;
  await host.hooks.get("before_model_resolve")[0]({ prompt: "q2" }, { ...USER, runId: "run-user-2", sessionKey: "agent:main:chat:direct:other" });
  let read = await readUntil(routingPath, (o, d) => d.length >= 2);
  assert.deepEqual(read.outcomes.filter((o) => o.requestId === read.decisions[0].requestId), [], "nothing at the grace");
  now.t += 10 * MIN;
  await host.hooks.get("before_model_resolve")[0]({ prompt: "q3" }, { ...USER, runId: "run-user-3", sessionKey: "agent:main:chat:direct:third" });
  read = await readUntil(routingPath, (o) => o.some((x) => x.requestId === read.decisions[0].requestId));
  const first = read.outcomes.find((o) => o.requestId === read.decisions[0].requestId);
  assert.deepEqual([first.outcome, first.settleReason], ["unsettled_at_ceiling", "settle_ceiling"]);
  assert.deepEqual(host.lines.error, []);
});

test("new host: an interactive run that fails before any model call settles run_error from agent_end after the grace", async () => {
  const host = fakeHost("2026.11.10");
  const now = { t: 1_800_000_000_000 };
  const routingPath = register(host, { now });
  await host.hooks.get("before_model_resolve")[0]({ prompt: "q" }, USER);
  now.t += 5 * SEC;
  host.dispatch("agent_end", { runId: USER.runId, success: false, error: "refused", messages: [] }, USER);
  now.t += RUN_END_GRACE_MS + MIN;
  await host.hooks.get("before_model_resolve")[0]({ prompt: "q2" }, { ...USER, runId: "run-user-2", sessionKey: "agent:main:chat:direct:other" });
  const { outcomes, decisions } = await readUntil(routingPath, (o, d) => o.length && d.length >= 2);
  const first = outcomes.find((o) => o.requestId === decisions[0].requestId);
  assert.deepEqual([first.outcome, first.settleReason], ["no_model_call", "run_error"]);
  assert.deepEqual(host.lines.error, []);
});
