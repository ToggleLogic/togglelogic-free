/*
 * ToggleLogic (Free Tier) — tests for the seam ABI 1.1 per-turn context fields.
 * (c) 2026 Motherboard, Inc. Source-available under the ToggleLogic Free-Tier
 * License (see LICENSE); all rights reserved.
 * PATENT PENDING.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { deriveTurnInput, attachmentModality, createHostAllowedModels } from "../src/intelligence/turn-context.js";
import { detectIntelligenceLayer, INTELLIGENCE_SEAM_ABI, INTELLIGENCE_SEAM_ABI_MINOR } from "../src/intelligence/detector.js";
import { createIntelligenceSeam } from "../src/intelligence/seam.js";
import { dispatchByMode } from "../src/routing/modes.js";
import { normalizeConfig } from "../src/config/normalize.js";
import { registerCapabilities } from "../src/capabilities.js";

const PLUGIN_VERSION = "2.7.1-rc.1";

// A generic host configuration: two providers, a default allow-list, and one
// agent with its own allow-list.
const HOST_CONFIG = {
  models: {
    providers: {
      "vendor-a": { models: [
        { id: "text-1", input: ["text"], reasoning: true, maxTokens: 16384, contextWindow: 1000000 },
        { id: "vision-1", input: ["text", "image"], reasoning: false, maxTokens: 4096 },
      ] },
      "vendor-b": { models: [{ id: "general-2" }] },
    },
  },
  agents: {
    defaults: { models: { "vendor-a/text-1": {}, "vendor-a/vision-1": {}, "vendor-b/general-2": {} } },
    list: [{ id: "narrow", models: { "vendor-b/general-2": {} } }, { id: "plain" }],
  },
};

// ── Turn input ─────────────────────────────────────────────────────────────

test("turn input: a prompt with no attachment list is a text-only turn", () => {
  assert.deepEqual(deriveTurnInput({ prompt: "hello" }), { modalities: ["text"], source: "host_event" });
  assert.deepEqual(deriveTurnInput({ prompt: "hello", attachments: [] }).modalities, ["text"]);
});

test("turn input: attachments add their modality (kind or mime type)", () => {
  assert.deepEqual(deriveTurnInput({ prompt: "p", attachments: [{ kind: "image", mimeType: "image/png" }] }).modalities, ["text", "image"]);
  assert.deepEqual(deriveTurnInput({ prompt: "p", attachments: [{ kind: "image" }] }).modalities, ["text", "image"]);
  assert.deepEqual(deriveTurnInput({ prompt: "p", attachments: { mimeType: "image/jpeg" } }).modalities, ["text", "image"]);
  assert.deepEqual(deriveTurnInput({ prompt: "p", attachments: [{ mimeType: "audio/mpeg" }] }).modalities, ["text", "audio"]);
  assert.deepEqual(deriveTurnInput({ prompt: "p", attachments: [{ mimeType: "application/pdf" }] }).modalities, ["text", "file"]);
  assert.deepEqual(deriveTurnInput({ prompt: "p", attachments: [{ kind: "image" }, { kind: "audio" }, {}] }).modalities, ["text", "image", "audio", "file"]);
  assert.deepEqual(deriveTurnInput({ attachments: [{ kind: "image" }] }).modalities, ["image"]);
  assert.equal(attachmentModality(null), "file");
});

test("turn input: unknown only when the host gives nothing", () => {
  for (const event of [undefined, null, {}, { prompt: "" }, { prompt: 42 }]) {
    assert.deepEqual(deriveTurnInput(event), { modalities: ["unknown"], source: "none" }, JSON.stringify(event));
  }
});

test("turn input is read-only", () => {
  const t = deriveTurnInput({ prompt: "p" });
  assert.ok(Object.isFrozen(t) && Object.isFrozen(t.modalities));
});

// ── Host allowed-model list ────────────────────────────────────────────────

test("allowed models: the default allow-list, with the host's own model metadata", () => {
  const allowed = createHostAllowedModels(HOST_CONFIG)(null);
  assert.equal(allowed.source, "defaults");
  assert.deepEqual(allowed.refs, ["vendor-a/text-1", "vendor-a/vision-1", "vendor-b/general-2"]);
  assert.deepEqual(allowed.models["vendor-a/text-1"], { input: ["text"], reasoning: true, maxTokens: 16384, contextWindow: 1000000 });
  assert.deepEqual(allowed.models["vendor-a/vision-1"], { input: ["text", "image"], reasoning: false, maxTokens: 4096 });
  assert.deepEqual(allowed.models["vendor-b/general-2"], {});
});

test("allowed models: an agent's own allow-list wins; an agent without one gets the default", () => {
  const forAgent = createHostAllowedModels(HOST_CONFIG);
  assert.deepEqual(forAgent("narrow").refs, ["vendor-b/general-2"]);
  assert.equal(forAgent("narrow").source, "agent");
  assert.equal(forAgent("plain").source, "defaults");
  assert.equal(forAgent("missing").source, "defaults");
  assert.equal(forAgent("narrow"), forAgent("narrow"), "answers are cached");
});

test("allowed models: no allow-list → every configured provider model; no models at all → null", () => {
  const noDefaults = { models: HOST_CONFIG.models };
  const allowed = createHostAllowedModels(noDefaults)(null);
  assert.equal(allowed.source, "providers");
  assert.deepEqual(allowed.refs, ["vendor-a/text-1", "vendor-a/vision-1", "vendor-b/general-2"]);
  assert.equal(createHostAllowedModels({})(null), null);
  assert.equal(createHostAllowedModels(undefined)("x"), null);
});

test("allowed models are read-only", () => {
  const allowed = createHostAllowedModels(HOST_CONFIG)(null);
  assert.ok(Object.isFrozen(allowed) && Object.isFrozen(allowed.refs) && Object.isFrozen(allowed.models));
  assert.ok(Object.isFrozen(allowed.models["vendor-a/text-1"]));
  assert.throws(() => { "use strict"; allowed.refs.push("x/y"); });
});

// ── Seam ABI minor and old↔new layer pairs ────────────────────────────────

// A licensed-layer stand-in. `shape: "new"` reads the 1.1 fields; `shape: "old"`
// is a layer that predates them and reads only the prompt and runtimeConfig.
async function layer({ shape, manifest = {} }) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tl-seam11-"));
  await fs.mkdir(path.join(root, "src"));
  const body = shape === "new"
    ? `exports.classify = function (prompt, ctx) {
  globalThis.__tlSeamSeen = ctx;
  const t = ctx && ctx.turnInput && ctx.turnInput.modalities;
  const ok = Array.isArray(t) && t.length === 1 && t[0] === "text";
  const allowed = ctx && ctx.hostAllowedModels && ctx.hostAllowedModels.refs || [];
  const ref = ok && allowed.includes("vendor-a/text-1") ? "vendor-a/text-1" : "vendor-b/general-2";
  return { recommended_model_ref: ref, confidence: 0.9, matched_rule: "fixture", required_tier: "general_purpose" };
};\n`
    : `exports.classify = function (prompt, ctx) {
  globalThis.__tlSeamSeenOld = { prompt: prompt, runtimeConfig: ctx && ctx.runtimeConfig };
  return { recommended_model_ref: "vendor-b/general-2", confidence: 0.9, matched_rule: "fixture", required_tier: "general_purpose" };
};\n`;
  await fs.writeFile(path.join(root, "src", "classifier.js"), body);
  await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ version: "9.9.0" }));
  await fs.writeFile(path.join(root, "normalized.json"), "{}");
  await fs.writeFile(path.join(root, "release-manifest.json"), JSON.stringify({
    product: "togglelogic-intelligence", version: "9.9.0", release_state: "released",
    seam_abi: INTELLIGENCE_SEAM_ABI, entrypoint: "src/classifier.js",
    entrypoint_sha256: crypto.createHash("sha256").update(body).digest("hex"),
    plugin_compatibility: { minimum: "2.0.0", maximum_exclusive: "3.0.0" }, ...manifest,
  }));
  return root;
}

function seamFor(root, hostConfig = HOST_CONFIG) {
  return createIntelligenceSeam({ path: root }, null, { acceptedModelRefs: [] }, PLUGIN_VERSION, null,
    { hostAllowedModels: createHostAllowedModels(hostConfig) });
}

test("seam ABI minor: a layer of any minor under the same major is accepted; its minor is reported", async () => {
  assert.equal(INTELLIGENCE_SEAM_ABI, 1);
  assert.equal(INTELLIGENCE_SEAM_ABI_MINOR, 1);
  for (const [minor, expect] of [[undefined, 0], [0, 0], [1, 1], [2, 2], ["x", 0]]) {
    const root = await layer({ shape: "old", manifest: minor === undefined ? {} : { seam_abi_minor: minor } });
    const r = await detectIntelligenceLayer(root, "", PLUGIN_VERSION);
    assert.equal(r.present, true, String(minor));
    assert.equal(r.seamAbiMinor, expect, String(minor));
  }
  const wrongMajor = await layer({ shape: "old", manifest: { seam_abi: 2, seam_abi_minor: 1 } });
  assert.equal((await detectIntelligenceLayer(wrongMajor, "", PLUGIN_VERSION)).present, false);
});

test("new layer: receives turnInput, hostAllowedModels and seamAbiMinor per turn, read-only", async () => {
  const seam = seamFor(await layer({ shape: "new" }));
  const text = await dispatchByMode({ mode: "intelligence", event: { prompt: "write a note" }, hookContext: { sessionKey: "s1" }, config: {}, seam, agent: undefined });
  assert.equal(text.selectedModel, "text-1");
  assert.equal(text.selectedProvider, "vendor-a");
  const seen = globalThis.__tlSeamSeen;
  assert.equal(seen.seamAbiMinor, 1);
  assert.deepEqual(seen.turnInput, { modalities: ["text"], source: "host_event" });
  assert.equal(seen.hostAllowedModels.source, "defaults");
  assert.ok(Object.isFrozen(seen.turnInput) && Object.isFrozen(seen.hostAllowedModels));

  const image = await dispatchByMode({ mode: "intelligence", event: { prompt: "what is this", attachments: [{ kind: "image" }] }, hookContext: {}, config: {}, seam });
  assert.equal(image.selectedModel, "general-2");
  assert.deepEqual(globalThis.__tlSeamSeen.turnInput.modalities, ["text", "image"]);

  const narrow = await dispatchByMode({ mode: "intelligence", event: { prompt: "write a note" }, hookContext: { agentId: "narrow" }, config: {}, seam, agent: "narrow" });
  assert.equal(narrow.selectedModel, "general-2", "the run's agent allow-list does not name text-1");
  assert.deepEqual(globalThis.__tlSeamSeen.hostAllowedModels.refs, ["vendor-b/general-2"]);
});

test("new layer on a host with no model configuration: hostAllowedModels is omitted, turnInput still sent", async () => {
  const seam = seamFor(await layer({ shape: "new" }), {});
  await dispatchByMode({ mode: "intelligence", event: { prompt: "write a note" }, hookContext: {}, config: {}, seam });
  assert.equal("hostAllowedModels" in globalThis.__tlSeamSeen, false);
  assert.deepEqual(globalThis.__tlSeamSeen.turnInput.modalities, ["text"]);
});

test("old layer (predates the fields): same choice as before, extra fields ignored", async () => {
  const seam = seamFor(await layer({ shape: "old" }));
  const r = await dispatchByMode({ mode: "intelligence", event: { prompt: "write a note", attachments: [{ kind: "image" }] }, hookContext: {}, config: {}, seam });
  assert.equal(r.selectedModel, "general-2");
  assert.equal(r.selectionReason, "intelligence");
  assert.equal(globalThis.__tlSeamSeenOld.prompt, "write a note");
});

// ── No behaviour change without Intelligence ───────────────────────────────

test("Intelligence absent: classify stays null and every mode's result is unchanged by the new fields", async () => {
  const seam = createIntelligenceSeam({ path: path.join(os.tmpdir(), "tl-no-such-layer-" + process.pid) }, null, null, PLUGIN_VERSION, null,
    { hostAllowedModels: createHostAllowedModels(HOST_CONFIG) });
  await seam.detect();
  assert.equal(seam.status(), "absent");
  assert.equal(await seam.classify({ prompt: "p", turnInput: deriveTurnInput({ prompt: "p" }) }), null);
  const config = { configuredRoutes: { default: "vendor-b/general-2" }, cheapHeuristic: { default: "vendor-a/text-1" } };
  for (const mode of ["passthrough", "configured", "cheap", "intelligence", "intelligence_unavailable"]) {
    const a = await dispatchByMode({ mode, event: { prompt: "p" }, hookContext: {}, config, seam });
    const b = await dispatchByMode({ mode, event: { prompt: "p", attachments: [{ kind: "image" }] }, hookContext: {}, config, seam });
    assert.deepEqual(a, b, mode);
  }
  const passthrough = await dispatchByMode({ mode: "intelligence", event: { prompt: "p" }, hookContext: {}, config, seam });
  assert.equal(passthrough.selectionReason, "passthrough");
  assert.equal(passthrough.selectionDetails.reason, "intelligence declined");
});

test("disabled Intelligence never calls the allowed-model lookup", async () => {
  let calls = 0;
  const seam = createIntelligenceSeam({ enabled: false }, null, null, PLUGIN_VERSION, null, { hostAllowedModels: () => { calls += 1; return null; } });
  assert.equal(await seam.classify({ prompt: "p" }), null);
  assert.equal(calls, 0);
});

test("wiring: the real hooks pass turnInput and the host's allow-list (from the host config) to the layer", async () => {
  const root = await layer({ shape: "new" });
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tl-seam11-wire-"));
  const hooks = new Map();
  const api = {
    config: { ...HOST_CONFIG, plugins: { entries: { togglelogic: { hooks: { allowConversationAccess: true } } } } },
    runtime: { version: "2026.11.4" },
    logger: { warn() {}, info() {}, debug() {} }, on(name, handler) { hooks.set(name, [...(hooks.get(name) ?? []), handler]); },
  };
  const raw = { mode: "intelligence", intelligence: { path: root }, features: { routing: { enabled: true } },
    logging: { enabled: true, path: path.join(dir, "routing.jsonl") }, audit: { path: path.join(dir, "audit.jsonl") }, costVisibility: { events: { path: path.join(dir, "events.jsonl") } } };
  registerCapabilities({ api, config: normalizeConfig(raw), version: PLUGIN_VERSION, fallbackLogger: api.logger, audit: { emit() {} } });
  const ctx = { agentId: "plain", sessionKey: "agent:plain:chat:direct:x", runId: "run-1", trigger: "user" };
  globalThis.__tlSeamSeen = null;
  const override = await hooks.get("before_model_resolve")[0]({ prompt: "write a note" }, ctx);
  assert.deepEqual(override, { providerOverride: "vendor-a", modelOverride: "text-1" });
  assert.deepEqual(globalThis.__tlSeamSeen.turnInput.modalities, ["text"]);
  assert.equal(globalThis.__tlSeamSeen.hostAllowedModels.source, "defaults");
  assert.deepEqual(globalThis.__tlSeamSeen.hostAllowedModels.models["vendor-a/text-1"].maxTokens, 16384);
  globalThis.__tlSeamSeen = null;
  await hooks.get("before_model_resolve")[0]({ prompt: "write a note" }, { ...ctx, agentId: "narrow", runId: "run-2", sessionKey: "agent:narrow:chat:direct:y" });
  assert.deepEqual(globalThis.__tlSeamSeen.hostAllowedModels.refs, ["vendor-b/general-2"]);
});
