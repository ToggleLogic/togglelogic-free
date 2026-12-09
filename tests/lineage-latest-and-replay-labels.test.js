/*
 * ToggleLogic (Free Tier) — `-latest` aliases join their lineage; replay reads the logged task label.
 * (c) 2026 Motherboard, Inc. Source-available under the ToggleLogic Free-Tier
 * License (see LICENSE); all rights reserved.
 * PATENT PENDING.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { deriveLineage } from "../src/routing/lineage.js";
import { validLineage, resolveLineage } from "../src/routing/lineage-resolver.js";
import { createPricing } from "../src/usage/pricing.js";
import { normalizeConfig } from "../src/config/normalize.js";
import { replayRecords, NOT_REPLAYABLE } from "../src/core/replay.js";

test("lineage: google/gemini-flash-latest belongs to google/gemini-flash", () => {
  assert.deepEqual(deriveLineage("google/gemini-flash-latest"), { lineage: "google/gemini-flash", lineageReason: null });
  assert.equal(deriveLineage("google/gemini-3.8-flash").lineage, "google/gemini-flash");
  assert.equal(validLineage("google/gemini-flash"), true);
  assert.equal(validLineage("google/gemini-flash-latest"), false, "the alias is a member, not a lineage");
});

test("lineage: the general moving-alias rule (-latest, _latest, @latest, :latest; any case) at the end only", () => {
  assert.equal(deriveLineage("openai/gpt-mini-latest").lineage, "openai/gpt-mini");
  assert.equal(deriveLineage("vendor/model@latest").lineage, "vendor/model");
  assert.equal(deriveLineage("vendor/model:latest").lineage, "vendor/model");
  assert.equal(deriveLineage("vendor/model_LATEST").lineage, "vendor/model");
  assert.equal(deriveLineage("anthropic/claude-3-7-sonnet-latest").lineage, "anthropic/claude-sonnet");
  assert.equal(deriveLineage("vendor/latest").lineage, "vendor/latest", "an undelimited name is kept");
  assert.equal(deriveLineage("vendor/latest-model").lineage, "vendor/latest-model", "only a trailing alias is removed");
  assert.equal(deriveLineage("vendor/-latest").lineage, null, "an alias with no stem has no lineage");
});

test("lineage: no regressions on attached versions and size labels", () => {
  assert.equal(deriveLineage("ollama/qwen2.5-7b").lineage, "ollama/qwen2.5-7b");
  assert.equal(deriveLineage("anthropic/claude-sonnet-4-6").lineage, "anthropic/claude-sonnet");
  assert.equal(deriveLineage("openai/gpt-5.5").lineage, "openai/gpt");
  assert.equal(deriveLineage("google/gemini-3.5-flash").lineage, "google/gemini-flash");
});

test("lineage: a family resolves to a concrete release over the alias on a release-date tie", () => {
  const catalog = [
    { ref: "google/gemini-flash-latest", releaseDate: "2026-09-02" },
    { ref: "google/gemini-3.8-flash", releaseDate: "2026-09-02" },
    { ref: "google/gemini-3.5-flash", releaseDate: "2026-05-19" },
  ];
  const all = catalog.map((r) => r.ref);
  assert.equal(resolveLineage({ lineage: "google/gemini-flash", allowedModels: all, catalog }).child, "google/gemini-3.8-flash");
  assert.equal(resolveLineage({ lineage: "google/gemini-flash", allowedModels: ["google/gemini-flash-latest"], catalog }).child, "google/gemini-flash-latest");
});

test("pricing: gemini-flash-latest still prices from Models.dev", async (t) => {
  const md = JSON.parse(fs.readFileSync(new URL("./fixtures/models-dev/bedrock-ergo-excerpt.json", import.meta.url), "utf8"));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tl-latest-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pricing = createPricing({ cachePath: path.join(dir, "c.json") }, null, { fetchImpl: async () => ({ ok: true, json: async () => md }), now: () => 1_800_000_000_000 });
  const p = await pricing.resolve("google/gemini-flash-latest");
  assert.deepEqual([p.priced, p.inputPerM, p.outputPerM, p.source, p.matched], [true, 0.75, 3.75, "models.dev", "gemini-flash-latest"]);
});

const SONNET = "anthropic/claude-sonnet-4-6";
const FLASH = "google/gemini-3.5-flash";
const HOST = { agents: { defaults: { model: { primary: FLASH }, models: { [FLASH]: {}, [SONNET]: {} } } } };
const line = (requestId, selectionReason, labelSeen, extra = {}) => JSON.stringify({ requestId, timestamp: "2026-12-01T00:00:00.000Z",
  requestedProvider: "google", requestedModel: "gemini-3.5-flash", selectedModel: null, selectedProvider: null, selectionReason,
  selectionDetails: { reason: "explicit Intelligence mode unavailable" }, mode: "intelligence_unavailable", pins: { labelSeen, task: null, all: null }, ...extra });

test("replay: the logged label (pins.labelSeen) replays a labelled turn through a work class; unlabelled turns are unchanged", async () => {
  const lines = [line("a", "passthrough", null), line("b", "passthrough", "writing"), line("c", "passthrough", "inbox"),
    JSON.stringify({ requestId: "old", selectionReason: "passthrough", selectedModel: null, selectedProvider: null, selectionDetails: {} })];
  const before = await replayRecords(lines, normalizeConfig({ mode: "intelligence" }), { hostConfig: HOST });
  assert.deepEqual([before.replayed, before.matched, before.differences.length], [4, 4, 0]);
  const policy = normalizeConfig({ mode: "intelligence", workClasses: { writing: { route: ["family:anthropic/claude-sonnet"] } } });
  const after = await replayRecords(lines, policy, { hostConfig: HOST });
  assert.deepEqual(after.notReplayable, { task_label_not_logged: 1 }, "a record without a logged label cannot be known under a label policy");
  assert.deepEqual([after.replayed, after.matched], [3, 2]);
  assert.deepEqual(after.differences, [{ requestId: "b", timestamp: "2026-12-01T00:00:00.000Z",
    recorded: { reason: "passthrough", model: null }, replayed: { reason: "work_class", model: SONNET } }]);
  const noHost = await replayRecords(lines, policy);
  assert.equal(noHost.differences[0].replayed.reason, "work_class_floor_unmet", "without a host allowlist a family stays unresolved");
});

test("replay: image guard records are not replayable (attachments are not logged)", () => {
  assert.equal(typeof NOT_REPLAYABLE.image_guard_text_only, "string");
});
