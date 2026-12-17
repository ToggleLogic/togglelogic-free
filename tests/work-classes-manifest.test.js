/*
 * ToggleLogic (Free Tier) — workClasses/capabilities in the manifest: schema parity and a labelled writing turn.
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
import { createInterceptor } from "../src/adapters/openclaw/interceptor.js";
import { configuredModels, resolveLineage } from "../src/routing/lineage-resolver.js";
import { validate } from "./support/json-schema.js";

const manifest = JSON.parse(fs.readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));
const schema = manifest.configSchema;

const SONNET = "anthropic/claude-sonnet-4-6";
const FLASH = "google/gemini-3.5-flash";
const GPT = "openai/gpt-5.5";
const HOST = { agents: { defaults: { model: { primary: FLASH }, models: { [FLASH]: {}, [SONNET]: {}, [GPT]: {} } } } };
const WRITING = { writing: { route: ["family:anthropic/claude-sonnet"] } };

// A full plugin config: every map holds one entry so its member keys are read.
const SEED = {
  mode: "intelligence",
  logging: { enabled: true, path: "/tmp/r.log", rotateSizeMb: 5 },
  routing: { fallbackLineages: ["google/gemini-flash"], settleCeilingMinutes: 120 },
  configuredRoutes: { inbox: "family:google/gemini-flash" },
  workClasses: { writing: { route: ["family:anthropic/claude-sonnet", GPT], requires: ["prose"], latencyBudgetMs: 9000 } },
  capabilities: { prose: ["family:anthropic/claude-sonnet"] },
  familyLatencyMs: { "family:anthropic/claude-sonnet": 4000 },
  cheapHeuristic: { default: FLASH, order: [FLASH] },
  intelligence: { enabled: true, path: "/tmp/i", registryPath: "", shadow: false, fallbackOnError: true, allowReleaseCandidate: false },
  ownerOverride: { enabled: true, statePath: "/tmp/p.json", askConsumer: "/tmp/a.py", askInterpreter: "python3", defaultPinLifetime: "task", taskPinStartWindowMinutes: 30, lifetimeStatePath: "/tmp/l.json" },
  audit: { enabled: true, path: "/tmp/a.jsonl", rotateSizeMb: 5 },
  costVisibility: { attribution: { deploymentId: "box", costCenter: "cc" }, pricing: { refreshHours: 24 } },
  governedEscalation: { localModel: "", displayNames: { providers: { google: "Google" }, models: {} } },
  features: { routing: { enabled: true }, ownerOverrideAsk: { enabled: true }, costVisibility: { enabled: true }, governedEscalation: { enabled: false } },
};

// Record every property normalizeConfig reads, as a path from the config root.
function readPaths(seed) {
  const paths = new Set();
  const wrap = (value, at) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return new Proxy(value, {
      get(target, key, receiver) {
        if (typeof key !== "string") return Reflect.get(target, key, receiver);
        paths.add([...at, key].join("\u0000"));
        return wrap(Reflect.get(target, key, receiver), [...at, key]);
      },
    });
  };
  normalizeConfig(wrap(structuredClone(seed), []));
  return [...paths].map((p) => p.split("\u0000"));
}

const deref = (s) => (s?.$ref ? s.$ref.replace(/^#\//, "").split("/").reduce((o, k) => o?.[k], schema) : s);
// Whether a config path is declared: a named property, a typed map entry, or
// anything under an object the schema leaves open (additionalProperties: true).
function declared(parts) {
  let s = schema;
  for (const part of parts) {
    s = deref(s);
    if (s?.properties && Object.hasOwn(s.properties, part)) { s = s.properties[part]; continue; }
    if (s?.additionalProperties === true) return true;
    if (s?.additionalProperties && typeof s.additionalProperties === "object") { s = s.additionalProperties; continue; }
    return false;
  }
  return true;
}

test("manifest parity: every config key normalize.js reads is declared in openclaw.plugin.json configSchema", () => {
  const read = readPaths(SEED);
  const tops = new Set(read.map((p) => p[0]));
  for (const key of ["workClasses", "capabilities", "familyLatencyMs"]) assert.ok(tops.has(key), `normalize.js reads ${key}`);
  const undeclared = read.filter((p) => !declared(p)).map((p) => p.join("."));
  assert.deepEqual(undeclared, [], `read by normalize.js but not declared: ${undeclared.join(", ")}`);
});

test("manifest parity: every closed-object key the manifest declares is read by normalize.js", () => {
  const read = new Set(readPaths(SEED).map((p) => p.join(".")));
  const unread = [];
  const walk = (s, at) => {
    s = deref(s);
    if (!s?.properties || s.additionalProperties === true) return;
    for (const [key, sub] of Object.entries(s.properties)) {
      const p = [...at, key].join(".");
      if (!read.has(p)) unread.push(p);
      walk(sub, [...at, key]);
    }
  };
  walk(schema, []);
  assert.deepEqual(unread, [], `declared but never read: ${unread.join(", ")}`);
});

test("manifest: a config with workClasses, capabilities and familyLatencyMs validates; bad entries are rejected", () => {
  assert.deepEqual(validate(schema, SEED), []);
  assert.deepEqual(validate(schema, { mode: "intelligence", workClasses: WRITING }), []);
  assert.ok(validate(schema, { workClasses: { writing: { route: ["not-a-ref"] } } }).some((e) => e.includes("does not match")));
  assert.ok(validate(schema, { workClasses: { writing: { route: [SONNET], model: SONNET } } }).some((e) => e.includes("unexpected property model")));
  assert.ok(validate(schema, { workClasses: { writing: { latencyBudgetMs: 0 } } }).some((e) => e.includes("not above 0")));
  assert.ok(validate(schema, { capabilities: { vision: "family:x/y" } }).some((e) => e.includes("expected array")));
  assert.ok(validate(schema, { familyLatencyMs: { [SONNET]: "fast" } }).some((e) => e.includes("expected number")));
  assert.ok(validate(schema, { workClass: WRITING }).some((e) => e.includes("unexpected property workClass")));
});

function interceptorFor(config, seamChoice) {
  const decisions = [];
  const interceptor = createInterceptor({
    config, hostConfig: HOST, logger: { write: async (d) => { decisions.push(d); } }, audit: { emit() {} },
    seam: { status: () => "available", classify: async () => seamChoice }, version: "2.6.0-test",
  });
  return { interceptor, decisions };
}

test("routing: a turn labelled taskType \"writing\" selects the anthropic/claude-sonnet lineage; mode and reason are recorded", async () => {
  const config = normalizeConfig({ mode: "intelligence", workClasses: WRITING, features: { routing: { enabled: true } } });
  // The seam would pick Flash; the labelled work class overlays the mode.
  const { interceptor, decisions } = interceptorFor(config, { providerOverride: "google", modelOverride: "gemini-3.5-flash", details: {} });
  const override = await interceptor({ prompt: "Draft a reply to the supplier.", metadata: { taskType: "Writing" } }, { agentId: "main", modelProviderId: "google", modelId: "gemini-3.5-flash" });
  assert.deepEqual(override, { modelOverride: "claude-sonnet-4-6", providerOverride: "anthropic" });
  const d = decisions.at(-1);
  assert.equal(d.selectionReason, "work_class");
  assert.equal(d.mode, "intelligence");
  assert.equal(d.selectedModel, SONNET);
  assert.equal(d.selectionDetails.workClass, "writing");
  assert.equal(d.selectionDetails.family, "anthropic/claude-sonnet");
  assert.equal(d.selectionDetails.member, "family:anthropic/claude-sonnet");
  assert.equal(d.pins.labelSeen, "writing");

  // An unlabelled turn is untouched: the seam's choice, as before.
  const plain = await interceptor({ prompt: "Draft a reply to the supplier." }, { agentId: "main", modelProviderId: "google", modelId: "gemini-3.5-flash" });
  assert.deepEqual(plain, { modelOverride: "gemini-3.5-flash", providerOverride: "google" });
  assert.equal(decisions.at(-1).selectionReason, "intelligence");
});

// Decision core with the same host allowlist resolver the interceptor builds.
function coreWith(pins = null) {
  let statePath = "/nonexistent/owner_model_override.json";
  if (pins) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tl-wc-pins-"));
    statePath = path.join(dir, "owner_model_override.json");
    fs.writeFileSync(statePath, JSON.stringify({ schema: "togglelogic-owner-pins/v2", pins }));
  }
  const policy = normalizeConfig({ mode: "intelligence", workClasses: WRITING, ownerOverride: { enabled: Boolean(pins), statePath } });
  const familyResolver = (family, agent) => resolveLineage({ lineage: family, allowedModels: configuredModels(HOST, agent), catalog: [] });
  return createDecisionCore({ policy, services: { seam: { status: () => "available", classify: async () => null }, familyResolver }, version: "2.6.0-test" });
}
const req = (context = {}, requested = { ref: FLASH, provider: "google", model: "gemini-3.5-flash", source: "default" }) => ({
  apiVersion: DECISION_API_VERSION, requestId: "r1", agent: "main", defaultRef: FLASH, requested,
  candidates: Object.keys(HOST.agents.defaults.models), fallbacks: [], host: { event: { metadata: { taskType: "writing" } }, context },
});
const rec = () => ({ requestId: "r1", selectedModel: null, selectedProvider: null, selectionReason: "passthrough", selectionDetails: {}, mode: null });
const FAR = Date.now() + 86_400_000;
const ALL_PIN = { all: { active: true, model_ref: GPT, set_by: "togglelogic-pin", set_at_ms: 1, expires_at_ms: FAR } };

test("writing work class: an active all-tasks owner pin still wins (owner_override)", async () => {
  const res = await coreWith(ALL_PIN).decide(req(), { decision: rec() });
  assert.equal(res.reason, "owner_override");
  assert.equal(res.decision.ref, GPT);
  assert.equal(res.pins.all.status, "applied");
});

test("writing work class: a task pin for the label still wins (task_pin)", async () => {
  const res = await coreWith({ "task:writing": { active: true, model_ref: GPT, set_by: "togglelogic-pin", set_at_ms: 1 } }).decide(req(), { decision: rec() });
  assert.equal(res.reason, "task_pin");
  assert.equal(res.decision.ref, GPT);
});

test("writing work class: the owner's own /model pick still wins over pins and the work class (R1)", async () => {
  const res = await coreWith(ALL_PIN).decide(req({}, { ref: GPT, provider: "openai", model: "gpt-5.5", source: "user" }), { decision: rec() });
  assert.equal(res.reason, "user_selection");
  assert.deepEqual(res.decision, { action: "passthrough" });
  assert.equal(res.pins.all.reason, "outranked_by_user");
});

test("writing work class: a scheduled run skips the pin as today, and the work class does not switch its provider (2.7.0-rc.2)", async () => {
  const decision = rec();
  const res = await coreWith(ALL_PIN).decide(req({ trigger: "cron" }), { decision });
  assert.equal(res.pins.all.reason, OWNER_PIN_SKIPPED_SCHEDULED_RUN);
  assert.equal(res.reason, "work_class_skipped_auth_profile");
  assert.deepEqual(res.decision, { action: "passthrough" }, "the run keeps its requested model");
  assert.equal(decision.selectedModel, FLASH);
  assert.equal(decision.selectionDetails.skipped.candidate, SONNET);
  assert.equal(decision.ownerPinSkipped.reason, OWNER_PIN_SKIPPED_SCHEDULED_RUN);
});

test("writing work class: with no pin it routes to the lineage's configured member", async () => {
  const res = await coreWith().decide(req(), { decision: rec() });
  assert.equal(res.reason, "work_class");
  assert.equal(res.decision.ref, SONNET);
  assert.equal(res.rationale.details.family, "anthropic/claude-sonnet");
});
