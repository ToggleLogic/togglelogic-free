/*
 * ToggleLogic (Free Tier) — Amazon Bedrock pricing per inference profile, and the image guard for text-only models.
 * (c) 2026 Motherboard, Inc. Source-available under the ToggleLogic Free-Tier
 * License (see LICENSE); all rights reserved.
 * PATENT PENDING.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createPricing, buildIndex } from "../src/usage/pricing.js";
import { isCurated, providerOf, candidateKeys, CURATED_PROVIDERS } from "../src/usage/normalize-ref.js";
import { normalizeConfig } from "../src/config/normalize.js";
import { createDecisionCore, DECISION_API_VERSION, IMAGE_GUARD_TEXT_ONLY, TEXT_ONLY_MODEL } from "../src/core/decide.js";
import { createInterceptor } from "../src/adapters/openclaw/interceptor.js";
import { createModelInputs, isTextOnly } from "../src/routing/model-inputs.js";
import { hasImageAttachment, isImageAttachment } from "../src/routing/decision.js";
import { configuredModels, resolveLineage, validLineage } from "../src/routing/lineage-resolver.js";
import { deriveLineage } from "../src/routing/lineage.js";
import { validate } from "./support/json-schema.js";

// Recorded Models.dev excerpt (api.json fetched 2026-12-08T15:07:22Z); no network in these tests.
const MODELS_DEV = JSON.parse(fs.readFileSync(new URL("./fixtures/models-dev/bedrock-ergo-excerpt.json", import.meta.url), "utf8"));
const ERGO_GLOBAL = "amazon-bedrock/global.amazon.ergo-1.0";
const ERGO_US = "amazon-bedrock/us.amazon.ergo-1.0";
const SONNET = "anthropic/claude-sonnet-4-6";
const FLASH = "google/gemini-3.5-flash";

function pricingFromFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tl-bedrock-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let fetches = 0;
  const pricing = createPricing({ cachePath: path.join(dir, "pricing-cache.json") }, null,
    { fetchImpl: async () => { fetches++; return { ok: true, json: async () => MODELS_DEV }; }, now: () => 1_800_000_000_000 });
  return { pricing, fetches: () => fetches, dir };
}

test("pricing: amazon-bedrock is a curated provider", () => {
  assert.ok(CURATED_PROVIDERS.includes("amazon-bedrock"));
  assert.equal(providerOf(ERGO_GLOBAL), "amazon-bedrock");
  assert.equal(providerOf("bedrock/us.amazon.ergo-1.0"), "amazon-bedrock");
  assert.equal(isCurated(ERGO_GLOBAL), true);
  assert.equal(isCurated(ERGO_US), true);
  assert.equal(isCurated("mistral/mistral-large"), false, "other providers stay outside the free-tier set");
});

test("pricing: each Bedrock inference profile keeps its own price key", () => {
  assert.equal(candidateKeys(ERGO_GLOBAL)[0], "amazon-bedrock::global-amazon-ergo-1-0");
  assert.equal(candidateKeys(ERGO_US)[0], "amazon-bedrock::us-amazon-ergo-1-0");
  assert.equal(candidateKeys(SONNET)[0], "claude-sonnet-4-6", "non-Bedrock refs keep the provider-less keys");
});

test("lineage: Bedrock inference profiles of one model share a lineage; the geography prefix is dropped", () => {
  assert.deepEqual(deriveLineage(ERGO_GLOBAL), { lineage: "amazon-bedrock/amazon.ergo", lineageReason: null });
  assert.deepEqual(deriveLineage(ERGO_US), { lineage: "amazon-bedrock/amazon.ergo", lineageReason: null });
  for (const prefix of ["eu", "apac", "jp", "au", "ca", "us-gov", "GLOBAL"]) {
    assert.equal(deriveLineage(`amazon-bedrock/${prefix}.amazon.ergo-1.0`).lineage, "amazon-bedrock/amazon.ergo", prefix);
  }
  assert.equal(deriveLineage("amazon-bedrock/amazon.ergo-1.0").lineage, "amazon-bedrock/amazon.ergo", "an id without a profile is the same lineage");
  assert.equal(deriveLineage("bedrock/us.amazon.ergo-1.0").lineage, "bedrock/amazon.ergo", "the bedrock alias drops it too");
  assert.equal(deriveLineage("amazon-bedrock/us.anthropic.claude-sonnet-4-6").lineage, "amazon-bedrock/anthropic.claude-sonnet");
  assert.equal(validLineage("amazon-bedrock/amazon.ergo"), true);
  assert.equal(validLineage("amazon-bedrock/global.amazon.ergo"), false, "a profile-prefixed name is a member, not a lineage");
});

test("lineage: the prefix rule is Bedrock-only and needs a vendor segment after the prefix", () => {
  assert.equal(deriveLineage("vendor/us.model-1").lineage, "vendor/us.model", "other providers keep the prefix");
  assert.equal(deriveLineage("amazon-bedrock/us.ergo-1.0").lineage, "amazon-bedrock/us.ergo", "no vendor segment: kept");
  assert.equal(deriveLineage("amazon-bedrock/usa.amazon.ergo-1.0").lineage, "amazon-bedrock/usa.amazon.ergo", "only known profile prefixes");
  assert.equal(deriveLineage("anthropic/claude-sonnet-4-6").lineage, "anthropic/claude-sonnet");
  assert.equal(deriveLineage("google/gemini-3.5-flash").lineage, "google/gemini-flash");
  assert.equal(deriveLineage("openai/gpt-5.5").lineage, "openai/gpt");
});

test("lineage: one family resolves either Ergo profile in allowlist order; price keys stay per profile", () => {
  const lineage = "amazon-bedrock/amazon.ergo";
  assert.equal(resolveLineage({ lineage, allowedModels: [FLASH, ERGO_GLOBAL, ERGO_US] }).child, ERGO_GLOBAL);
  assert.equal(resolveLineage({ lineage, allowedModels: [FLASH, ERGO_US, ERGO_GLOBAL] }).child, ERGO_US);
  assert.equal(resolveLineage({ lineage, allowedModels: [FLASH, SONNET] }).child, null);
  assert.notEqual(candidateKeys(ERGO_GLOBAL)[0], candidateKeys(ERGO_US)[0]);
});

test("lineage: cost rows for both Ergo profiles carry the shared lineage and their own prices", async (t) => {
  const { pricing } = pricingFromFixture(t);
  const g = await pricing.resolve(ERGO_GLOBAL);
  const u = await pricing.resolve(ERGO_US);
  assert.equal(deriveLineage(ERGO_GLOBAL).lineage, deriveLineage(ERGO_US).lineage);
  assert.notEqual(g.inputPerM, u.inputPerM);
});

test("pricing: global Ergo prices 1.00/3.00 and US Ergo 1.10/3.30 per million from Models.dev", async (t) => {
  const { pricing } = pricingFromFixture(t);
  const g = await pricing.resolve(ERGO_GLOBAL);
  const u = await pricing.resolve(ERGO_US);
  assert.deepEqual([g.curated, g.priced, g.inputPerM, g.outputPerM, g.cacheReadPerM, g.cacheWritePerM, g.source], [true, true, 1, 3, 0.03, 1.25, "models.dev"]);
  assert.deepEqual([u.curated, u.priced, u.inputPerM, u.outputPerM, u.cacheReadPerM, u.cacheWritePerM, u.source], [true, true, 1.1, 3.3, 0.033, 1.375, "models.dev"]);
  // Every Ergo call gets a dollar figure (0 unpriced): 1M in + 1M out.
  assert.equal(pricing.costUsd(g, { input: 1_000_000, output: 1_000_000 }), 4);
  assert.equal(Math.round(pricing.costUsd(u, { input: 1_000_000, output: 1_000_000 }) * 1e6) / 1e6, 4.4);
});

test("pricing: Bedrock-served Claude prices at its Bedrock profile rate; first-party Claude is unchanged", async (t) => {
  const { pricing } = pricingFromFixture(t);
  const bedrock = await pricing.resolve("amazon-bedrock/us.anthropic.claude-sonnet-4-6");
  assert.deepEqual([bedrock.inputPerM, bedrock.outputPerM], [3.3, 16.5]);
  const direct = await pricing.resolve(SONNET);
  assert.deepEqual([direct.inputPerM, direct.outputPerM, direct.matched], [3, 15, "claude-sonnet-4-6"]);
});

test("pricing: the provider-less index is unchanged by the Bedrock keys (first-party rows still win)", () => {
  const idx = buildIndex({ modelsDev: MODELS_DEV });
  assert.equal(idx.get("claude-sonnet-4-6").inputPerM, 3);
  assert.equal(idx.get("amazon-bedrock::global-amazon-ergo-1-0").inputPerM, 1);
  assert.equal(idx.get("amazon-bedrock::us-amazon-ergo-1-0").inputPerM, 1.1);
});

test("model inputs: Models.dev modalities mark Ergo text-only and Claude/Gemini image-capable", async (t) => {
  const { pricing } = pricingFromFixture(t);
  assert.equal(pricing.inputModalitiesSync(ERGO_GLOBAL), null, "nothing in memory before the index is built; never fetches");
  await pricing.ensureIndex();
  assert.deepEqual(pricing.inputModalitiesSync(ERGO_GLOBAL), ["text"]);
  assert.deepEqual(pricing.inputModalitiesSync(ERGO_US), ["text"]);
  const inputs = createModelInputs({ pricing });
  assert.equal(isTextOnly(inputs(ERGO_GLOBAL)), true);
  assert.equal(isTextOnly(inputs(SONNET)), false);
  assert.equal(isTextOnly(inputs(FLASH)), false);
  assert.equal(inputs("vendor/unknown-model"), null);
  assert.equal(isTextOnly(null), false, "unknown is never treated as text-only");
});

test("model inputs: the local price cache supplies modalities at startup without a fetch", async (t) => {
  const { pricing, fetches, dir } = pricingFromFixture(t);
  fs.writeFileSync(path.join(dir, "pricing-cache.json"), JSON.stringify({ fetchedAt: 1, source: "test", data: MODELS_DEV }));
  assert.equal(await pricing.loadCachedModalities(), true);
  assert.deepEqual(pricing.inputModalitiesSync(ERGO_GLOBAL), ["text"]);
  assert.equal(fetches(), 0);
});

test("model inputs: the host's own model definition answers first", () => {
  const hostConfig = { models: { providers: { "amazon-bedrock": { models: [{ id: "global.amazon.ergo-1.0", input: ["text"] }] }, local: { models: [{ id: "vlm", input: ["text", "image"] }] } } } };
  const inputs = createModelInputs({ hostConfig, pricing: { inputModalitiesSync: () => ["text", "image"] } });
  assert.deepEqual(inputs(ERGO_GLOBAL), ["text"]);
  assert.deepEqual(inputs("local/vlm"), ["text", "image"]);
});

test("image detection: kind \"image\" without a mime type, or an image/* mime type", () => {
  assert.equal(isImageAttachment({ kind: "image" }), true);
  assert.equal(isImageAttachment({ kind: "document", mimeType: "application/pdf" }), false);
  assert.equal(isImageAttachment({ mimeType: "image/png" }), true);
  assert.equal(hasImageAttachment({ attachments: [{ kind: "audio" }, { kind: "image" }] }), true);
  assert.equal(hasImageAttachment({ attachments: [] }), false);
  assert.equal(hasImageAttachment({}), false);
});

// Decision core over a host allowlist that includes Ergo, with catalog modalities.
const HOST = { agents: { defaults: { model: { primary: FLASH }, models: { [FLASH]: {}, [SONNET]: {}, [ERGO_GLOBAL]: {} } } } };
const IMAGE = [{ kind: "image" }];
async function coreFor(t, policyRaw, { pins = null } = {}) {
  const { pricing } = pricingFromFixture(t);
  await pricing.ensureIndex();
  let ownerOverride = {};
  if (pins) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tl-ergo-pin-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const statePath = path.join(dir, "owner_model_override.json");
    fs.writeFileSync(statePath, JSON.stringify({ schema: "togglelogic-owner-pins/v2", pins }));
    ownerOverride = { enabled: true, statePath };
  }
  const familyResolver = (family, agent) => resolveLineage({ lineage: family, allowedModels: configuredModels(HOST, agent), catalog: [] });
  const audits = [];
  const core = createDecisionCore({ policy: normalizeConfig({ ...policyRaw, ownerOverride }),
    services: { seam: { status: () => "absent", classify: async () => null }, familyResolver, modelInputs: createModelInputs({ hostConfig: HOST, pricing }), audit: { emit: (e) => audits.push(e) } }, version: "2.6.0-test" });
  return { core, audits };
}
const req = (event, context = {}) => ({ apiVersion: DECISION_API_VERSION, requestId: "r1", agent: "main", defaultRef: FLASH,
  requested: { ref: FLASH, provider: "google", model: "gemini-3.5-flash", source: "default" }, candidates: Object.keys(HOST.agents.defaults.models), fallbacks: [], host: { event, context } });
const rec = () => ({ requestId: "r1", selectedModel: null, selectedProvider: null, selectionReason: "passthrough", selectionDetails: {}, mode: null });

test("image guard: a work class skips text-only Ergo on an image turn and takes the next member; text turns still get Ergo", async (t) => {
  const { core } = await coreFor(t, { mode: "passthrough", workClasses: { coding: { route: [ERGO_GLOBAL, "family:anthropic/claude-sonnet"] } } });
  const text = await core.decide(req({ metadata: { taskType: "coding" } }), { decision: rec() });
  assert.equal(text.reason, "work_class");
  assert.equal(text.decision.ref, ERGO_GLOBAL);
  const decision = rec();
  const image = await core.decide(req({ metadata: { taskType: "coding" }, attachments: IMAGE }), { decision });
  assert.equal(image.reason, "work_class");
  assert.equal(image.decision.ref, SONNET);
  assert.deepEqual(decision.selectionDetails.member, "family:anthropic/claude-sonnet");
});

test("image guard: a work class with only Ergo is a loud floor_unmet on an image turn, never Ergo", async (t) => {
  const { core } = await coreFor(t, { mode: "passthrough", workClasses: { coding: { route: [ERGO_GLOBAL] } } });
  const res = await core.decide(req({ metadata: { taskType: "coding" }, attachments: IMAGE }), { decision: rec() });
  assert.equal(res.reason, "work_class_floor_unmet");
  assert.deepEqual(res.decision, { action: "passthrough" });
  assert.deepEqual(res.rationale.details.excluded, [{ member: ERGO_GLOBAL, ref: ERGO_GLOBAL, reason: TEXT_ONLY_MODEL }]);
});

test("image guard: a configured route or cheap default to Ergo becomes a loud passthrough on an image turn", async (t) => {
  for (const policy of [{ mode: "configured", configuredRoutes: { default: ERGO_GLOBAL } }, { mode: "cheap", cheapHeuristic: { default: ERGO_GLOBAL } }]) {
    const { core, audits } = await coreFor(t, policy);
    const ok = await core.decide(req({}), { decision: rec() });
    assert.equal(ok.decision.ref, ERGO_GLOBAL, `${policy.mode}: text turn routes to Ergo`);
    const decision = rec();
    const res = await core.decide(req({ attachments: [{ kind: "other" }, { mimeType: "image/jpeg" }] }), { decision });
    assert.equal(res.reason, IMAGE_GUARD_TEXT_ONLY);
    assert.deepEqual(res.decision, { action: "passthrough" });
    assert.equal(decision.selectedModel, null);
    assert.equal(decision.selectionDetails.blockedRef, ERGO_GLOBAL);
    assert.deepEqual(decision.selectionDetails.inputModalities, ["text"]);
    assert.ok(audits.some((e) => e.outcome === "failure" && e.details?.selectionReason === IMAGE_GUARD_TEXT_ONLY), "loud failure audit");
  }
});

test("image guard: an owner pin to Ergo is not applied on an image turn (text_only_model) and applies on a text turn", async (t) => {
  const pins = { all: { active: true, model_ref: ERGO_GLOBAL, set_by: "togglelogic-pin", set_at_ms: 1, expires_at_ms: Date.now() + 86_400_000 } };
  const { core } = await coreFor(t, { mode: "configured", configuredRoutes: { default: SONNET } }, { pins });
  const text = await core.decide(req({}), { decision: rec() });
  assert.equal(text.reason, "owner_override");
  assert.equal(text.decision.ref, ERGO_GLOBAL);
  const image = await core.decide(req({ attachments: IMAGE }), { decision: rec() });
  assert.equal(image.reason, "configured");
  assert.equal(image.decision.ref, SONNET);
  assert.equal(image.pins.all.status, "not_applied");
  assert.equal(image.pins.all.reason, TEXT_ONLY_MODEL);
});

test("image guard: unknown model metadata is not blocked", async (t) => {
  const { core } = await coreFor(t, { mode: "configured", configuredRoutes: { default: "vendor/unknown-model" } });
  const res = await core.decide(req({ attachments: IMAGE }), { decision: rec() });
  assert.equal(res.reason, "configured");
  assert.equal(res.decision.ref, "vendor/unknown-model");
});

test("image guard: end to end through the OpenClaw interceptor with the pricing catalog", async (t) => {
  const { pricing } = pricingFromFixture(t);
  await pricing.ensureIndex();
  const decisions = [];
  const config = normalizeConfig({ mode: "configured", configuredRoutes: { default: ERGO_GLOBAL }, features: { routing: { enabled: true } } });
  const interceptor = createInterceptor({ config, hostConfig: HOST, logger: { write: async (d) => { decisions.push(d); } }, audit: { emit() {} },
    seam: { status: () => "absent", classify: async () => null }, version: "2.6.0-test", pricing });
  const routed = await interceptor({ prompt: "refactor this module" }, { agentId: "main" });
  assert.deepEqual(routed, { modelOverride: "global.amazon.ergo-1.0", providerOverride: "amazon-bedrock" });
  const guarded = await interceptor({ prompt: "what is in this screenshot?", attachments: [{ kind: "image" }] }, { agentId: "main" });
  assert.ok(!guarded || (!guarded.modelOverride && !guarded.providerOverride), "no override to Ergo");
  const d = decisions.at(-1);
  assert.equal(d.selectionReason, IMAGE_GUARD_TEXT_ONLY);
  assert.deepEqual(d.capabilityNeeds, ["attachments", "vision"]);
});

test("decision-response schema: image guard responses validate", async (t) => {
  const schema = JSON.parse(fs.readFileSync(new URL("../docs/design/schemas/decision-response.v1.schema.json", import.meta.url), "utf8"));
  const pins = { all: { active: true, model_ref: ERGO_GLOBAL, set_by: "togglelogic-pin", set_at_ms: 1, expires_at_ms: Date.now() + 86_400_000 } };
  const { core } = await coreFor(t, { mode: "configured", configuredRoutes: { default: ERGO_GLOBAL } }, { pins });
  const res = await core.decide(req({ attachments: IMAGE }), { decision: rec() });
  assert.equal(res.reason, IMAGE_GUARD_TEXT_ONLY);
  assert.equal(res.pins.all.reason, TEXT_ONLY_MODEL);
  assert.deepEqual(validate(schema, res), []);
});
