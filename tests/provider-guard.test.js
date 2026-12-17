/*
 * ToggleLogic (Free Tier) — a work class or engine choice never switches a run to a provider it can't use (node --test, no deps).
 * (c) 2026 Motherboard, Inc. Source-available under the ToggleLogic Free-Tier
 * License (see LICENSE); all rights reserved.
 * PATENT PENDING.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { normalizeConfig } from "../src/config/normalize.js";
import { createDecisionCore, DECISION_API_VERSION } from "../src/core/decide.js";
import { createInterceptor } from "../src/adapters/openclaw/interceptor.js";
import { createLogger } from "../src/observability/logger.js";
import { guardEngineChoice, runCredentialBinding, authProfileProvider } from "../src/routing/provider-guard.js";

const FLASH = "google/gemini-3.5-flash";
const FLASH_LITE = "google/gemini-3.5-flash-lite";
const SONNET = "anthropic/claude-sonnet-4-6";
const GPT = "openai/gpt-5.5";
const HOST = {
  agents: { defaults: { model: { primary: FLASH, fallbacks: [SONNET] }, models: { [FLASH]: {}, [FLASH_LITE]: {}, [SONNET]: {}, [GPT]: {} } } },
  auth: { profiles: { "google:default": { provider: "google", mode: "api_key" }, "work-key": { provider: "anthropic", mode: "api_key" } } },
};
const WRITING = { writing: { route: ["family:anthropic/claude-sonnet"] } };
// The run shape of a scheduled job whose credentials are bound to its provider:
// the host default model, trigger "cron", a host task label for writing.
const CRON = { agentId: "main", sessionKey: "agent:main:cron:job-1:run:s-1", runId: "run-cron-1", trigger: "cron", jobId: "job-1",
  modelProviderId: "google", modelId: "gemini-3.5-flash", taskType: "writing" };
const USER = { agentId: "main", sessionKey: "agent:main:chat:direct:owner", runId: "run-user-1", trigger: "user",
  modelProviderId: "google", modelId: "gemini-3.5-flash", taskType: "writing" };

async function fixture(t, { workClasses = WRITING, mode = "intelligence", classify = async () => null, sessionEntry = null, hostConfig = HOST } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tl-provider-guard-"));
  const routing = createLogger({ enabled: true, path: path.join(dir, "routing.jsonl"), rotateSizeMb: 1 });
  const config = normalizeConfig({ mode, workClasses, costVisibility: { events: { path: path.join(dir, "events.jsonl") } } });
  const hostSession = sessionEntry ? { getSessionEntryAsync: async () => sessionEntry } : null;
  const route = createInterceptor({ config, hostConfig, hostSession, logger: routing, version: "test", seam: { status: () => "available", classify } });
  t.after(async () => { await routing.flush(); await fs.rm(dir, { recursive: true, force: true }); });
  const decisions = async () => { await routing.flush(); return (await fs.readFile(routing.path, "utf8")).trim().split("\n").filter(Boolean).map(JSON.parse); };
  return { route, decisions };
}

test("the exact failing run shape: a scheduled run on google/gemini-3.5-flash (credentials google:default) with workClasses.writing -> family:anthropic/claude-sonnet stays on gemini", async (t) => {
  const f = await fixture(t);
  const override = await f.route({ prompt: "daily summary" }, CRON);
  assert.deepEqual(override, {}, "no provider or model override: the run keeps its model");
  const [d] = await f.decisions();
  assert.equal(d.selectionReason, "work_class_skipped_auth_profile");
  assert.equal(d.selectedModel, FLASH);
  assert.equal(d.selectedProvider, "google");
  assert.equal(d.selectionDetails.boundProvider, "google");
  assert.equal(d.selectionDetails.bindingBasis, "scheduled_run");
  assert.equal(d.selectionDetails.skipped.reason, "work_class");
  assert.equal(d.selectionDetails.skipped.candidate, SONNET);
  assert.equal(d.selectionDetails.skipped.details.workClass, "writing");
  assert.equal(d.sessionKind, "cron");
});

test("a scheduled run still takes a work-class member on its own provider", async (t) => {
  const f = await fixture(t, { workClasses: { writing: { route: [FLASH_LITE] } } });
  const override = await f.route({ prompt: "daily summary" }, CRON);
  assert.deepEqual(override, { providerOverride: "google", modelOverride: "gemini-3.5-flash-lite" });
  assert.equal((await f.decisions())[0].selectionReason, "work_class");
});

test("an interactive run with no bound credentials keeps the 2.6.x work-class behaviour", async (t) => {
  const f = await fixture(t);
  const override = await f.route({ prompt: "draft a reply" }, USER);
  assert.deepEqual(override, { providerOverride: "anthropic", modelOverride: "claude-sonnet-4-6" });
  assert.equal((await f.decisions())[0].selectionReason, "work_class");
});

test("a session whose user locked an auth profile to another provider keeps its model; an automatic profile does not bind", async (t) => {
  const locked = await fixture(t, { sessionEntry: { authProfileOverride: "google:default", authProfileOverrideSource: "user" } });
  assert.deepEqual(await locked.route({ prompt: "draft" }, USER), {});
  const [d] = await locked.decisions();
  assert.equal(d.selectionReason, "work_class_skipped_auth_profile");
  assert.equal(d.selectionDetails.bindingBasis, "session_auth_profile");
  assert.equal(d.selectionDetails.authProfile, "google:default");
  const auto = await fixture(t, { sessionEntry: { authProfileOverride: "google:default", authProfileOverrideSource: "auto" } });
  assert.deepEqual(await auto.route({ prompt: "draft" }, USER), { providerOverride: "anthropic", modelOverride: "claude-sonnet-4-6" });
});

test("an auth profile named in the hook context binds the run; its provider comes from the host auth config, else the id", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await f.route({ prompt: "draft" }, { ...USER, authProfileId: "google:default" }), {});
  assert.equal((await f.decisions())[0].selectionDetails.bindingBasis, "hook_context");
  // A profile whose configured provider IS the candidate's: the choice stands.
  const g = await fixture(t);
  assert.deepEqual(await g.route({ prompt: "draft" }, { ...USER, runId: "r2", authProfileId: "work-key" }), { providerOverride: "anthropic", modelOverride: "claude-sonnet-4-6" });
  assert.equal(authProfileProvider("work-key", HOST), "anthropic");
  assert.equal(authProfileProvider("xai:default", HOST), "xai");
  assert.equal(authProfileProvider("plain", HOST), null);
  assert.equal(runCredentialBinding({ context: { authProfileId: "google:default", authProfileIdSource: "auto" } }), null);
});

test("a model the host marks as chosen for the run is never replaced: work_class_skipped_explicit_model", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await f.route({ prompt: "draft" }, { ...USER, modelOverrideSource: "user" }), {});
  const [d] = await f.decisions();
  assert.equal(d.selectionReason, "work_class_skipped_explicit_model");
  assert.equal(d.selectedModel, FLASH);
  assert.equal(d.selectionDetails.requestedSource, "explicit");
});

test("a request selection (a job or one-off model unlike the host default) keeps its precedence over a work class, on any trigger", async (t) => {
  const f = await fixture(t);
  for (const ctx of [{ ...CRON, modelId: "gpt-5.5", modelProviderId: "openai" }, { ...USER, runId: "r3", modelId: "gpt-5.5", modelProviderId: "openai" }]) {
    assert.deepEqual(await f.route({ prompt: `draft ${ctx.trigger}` }, ctx), {});
  }
  assert.deepEqual((await f.decisions()).map((d) => d.selectionReason), ["request_selection", "request_selection"]);
});

test("an Intelligence choice gets the same rule: another provider on a scheduled run is skipped, the same provider applies", async (t) => {
  const cross = await fixture(t, { workClasses: {}, classify: async () => ({ providerOverride: "anthropic", modelOverride: "claude-sonnet-4-6" }) });
  assert.deepEqual(await cross.route({ prompt: "x" }, { ...CRON, taskType: undefined }), {});
  const [d] = await cross.decisions();
  assert.equal(d.selectionReason, "intelligence_skipped_auth_profile");
  assert.equal(d.selectionDetails.skipped.candidate, SONNET);
  const same = await fixture(t, { workClasses: {}, classify: async () => ({ providerOverride: "google", modelOverride: "gemini-3.5-flash-lite" }) });
  assert.deepEqual(await same.route({ prompt: "x" }, { ...CRON, taskType: undefined }), { providerOverride: "google", modelOverride: "gemini-3.5-flash-lite" });
  assert.equal((await same.decisions())[0].selectionReason, "intelligence");
  const user = await fixture(t, { workClasses: {}, classify: async () => ({ providerOverride: "anthropic", modelOverride: "claude-sonnet-4-6" }) });
  assert.deepEqual(await user.route({ prompt: "x" }, { ...USER, taskType: undefined }), { providerOverride: "anthropic", modelOverride: "claude-sonnet-4-6" });
});

test("a skipped choice is not re-routed by an integration route hint", async () => {
  const core = createDecisionCore({ policy: normalizeConfig({ mode: "passthrough", workClasses: WRITING }),
    services: { seam: { status: () => "absent", classify: async () => null }, familyResolver: () => ({ child: SONNET, reason: "configured" }) } });
  const decision = { requestId: "r1", selectedModel: null, selectedProvider: null, selectionReason: "passthrough", selectionDetails: {}, mode: null };
  const res = await core.decide({ apiVersion: DECISION_API_VERSION, requestId: "r1", agent: "main", defaultRef: FLASH,
    requested: { ref: FLASH, provider: "google", model: "gemini-3.5-flash", source: "default" }, candidates: [FLASH, SONNET], fallbacks: [],
    routeHint: { providerOverride: "openai", modelOverride: "gpt-5.5" }, host: { event: {}, context: { trigger: "cron", taskType: "writing" } } }, { decision });
  assert.equal(res.reason, "work_class_skipped_auth_profile");
  assert.deepEqual(res.decision, { action: "passthrough" });
});

test("a held preflight work-class choice is not handed to a model hook that carries another model: the hook decides again", async (t) => {
  const f = await fixture(t);
  const ctx = { ...USER, runId: "run-pf" };
  await f.route.preflight({ prompt: "draft" }, { ...ctx, modelProviderId: undefined, modelId: undefined });
  const override = await f.route({ prompt: "draft" }, { ...ctx, modelOverrideSource: "user" });
  assert.deepEqual(override, {});
  const decisions = await f.decisions();
  assert.deepEqual(decisions.map((d) => d.selectionReason), ["work_class", "work_class_skipped_explicit_model"]);
});

test("guardEngineChoice leaves every other reason, and an unbound run, alone", () => {
  const routed = { override: { providerOverride: "anthropic", modelOverride: "claude-sonnet-4-6" }, selectedModel: SONNET, selectedProvider: "anthropic", selectionDetails: {} };
  const requested = { ref: FLASH, provider: "google", model: "gemini-3.5-flash", source: "default" };
  for (const selectionReason of ["configured", "cheap_default", "passthrough", "owner_override", "task_pin", "integration_route_hint", "work_class_floor_unmet"]) {
    assert.equal(guardEngineChoice({ result: { ...routed, selectionReason }, requested, binding: { provider: "google", basis: "hook_context" } }), null, selectionReason);
  }
  assert.equal(guardEngineChoice({ result: { ...routed, selectionReason: "work_class" }, requested, binding: null }), null);
  const kept = guardEngineChoice({ result: { ...routed, selectionReason: "pin" }, requested, binding: { provider: null, basis: "scheduled_run" } });
  assert.equal(kept.selectionReason, "intelligence_skipped_auth_profile");
  assert.deepEqual(kept.override, {});
  const none = guardEngineChoice({ result: { ...routed, selectionReason: "work_class" }, requested: { ref: null, provider: null, model: null, source: "none" }, defaultRef: FLASH, binding: { provider: null, basis: "scheduled_run" } });
  assert.equal(none.selectedModel, FLASH, "with nothing requested the host default is the model kept");
});
