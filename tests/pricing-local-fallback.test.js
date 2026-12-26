/*
 * ToggleLogic (Free Tier) — local price fallback table unit tests (node --test, no deps).
 * (c) 2026 Motherboard, Inc. Source-available under the ToggleLogic Free-Tier
 * License (see LICENSE); all rights reserved.
 * PATENT PENDING.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildIndex, createPricing } from "../src/usage/pricing.js";
import { createCostObserver } from "../src/usage/cost-observer.js";
import { normalizeConfig } from "../src/config/normalize.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TABLE_PATH = path.join(HERE, "..", "src", "usage", "pricing-local-fallback.json");
const TABLE = JSON.parse(readFileSync(TABLE_PATH, "utf8"));
// Gap-fill rows only; dated rows (from/until) apply at call time inside their window.
const UNDATED = TABLE.models.filter((e) => e.from == null && e.until == null);
const BUNDLED = JSON.parse(readFileSync(path.join(HERE, "..", "src", "usage", "pricing-fallback.json"), "utf8"));

function pricing(modelsDev, { cache = true, override } = {}) {
  return createPricing(
    {
      cachePath: path.join(os.tmpdir(), `tl-lf-${Math.random().toString(36).slice(2)}.json`),
      refreshHours: 24,
      ...(override ? { userPriceOverridePath: override } : {}),
    },
    { warn() {} },
    { fetchImpl: async () => ({ ok: true, json: async () => modelsDev }), now: () => 1_800_000_000_000 },
  );
}

// A Models.dev feed that carries no price for the models in the table.
const EMPTY_FEED = { anthropic: { models: { "claude-opus-4-7": { cost: { input: 5, output: 25 } } } } };

test("table: every row names a provider URL and a retrieval date, and is fully priced", () => {
  assert.ok(TABLE.table_version, "table is versioned");
  assert.ok(TABLE.models.length > 0);
  for (const e of TABLE.models) {
    assert.match(e.source_url, /^https:\/\//, `${e.m} needs a source URL`);
    assert.match(e.retrieved, /^\d{4}-\d{2}-\d{2}$/, `${e.m} needs a retrieval date`);
    assert.ok(e.i > 0 && e.o > 0, `${e.m} needs positive input and output rates`);
  }
});

test("table: models with no published price are listed as unsourced and carry no rate", () => {
  // An unsourced model has no UNDATED rate; a dated row may price it inside a window.
  const priced = new Set(UNDATED.map((e) => `${e.p}/${e.m}`));
  assert.ok(TABLE.unsourced.length > 0);
  for (const u of TABLE.unsourced) {
    assert.ok(u.reason && u.checked_url, `${u.m} must say why and where it was checked`);
    assert.equal(priced.has(`${u.p}/${u.m}`), false, `${u.m} must not also have a rate`);
  }
});

test("local fallback prices a model Models.dev does not, with source local-fallback and a file digest", async () => {
  const p = pricing(EMPTY_FEED);
  for (const e of UNDATED) {
    const r = await p.resolve(`${e.p}/${e.m}`);
    assert.equal(r.priced, true, `${e.p}/${e.m} must price from the local table`);
    assert.equal(r.source, "local-fallback");
    assert.match(r.priceVersion, /^sha256:[0-9a-f]{64}$/);
    assert.equal(r.inputPerM, e.i);
    assert.equal(r.outputPerM, e.o);
  }
});

test("local fallback: dollar math and cache tiers use the table rates", async () => {
  const p = pricing(EMPTY_FEED);
  const r = await p.resolve("anthropic/claude-sonnet-4-6");
  const row = TABLE.models.find((e) => e.m === "claude-sonnet-4-6");
  const b = p.costBreakdown(r, { input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000, cacheWrite: 1_000_000 });
  assert.equal(b.source, "local-fallback");
  assert.equal(b.cacheBasis, "source-cache-rate");
  assert.ok(Math.abs(b.total - (row.i + row.o + row.cr + row.cw)) < 1e-9);
});

test("Models.dev wins over the local table when it has a price", async () => {
  const p = pricing({ anthropic: { models: { "claude-sonnet-4-6": { cost: { input: 7, output: 9 } } } } });
  const r = await p.resolve("anthropic/claude-sonnet-4-6");
  assert.equal(r.source, "models.dev");
  assert.equal(r.inputPerM, 7);
});

test("a deployment override wins over the local table", async () => {
  const overridePath = path.join(os.tmpdir(), `tl-ov-${Math.random().toString(36).slice(2)}.json`);
  const { writeFileSync } = await import("node:fs");
  writeFileSync(overridePath, JSON.stringify({ models: [{ m: "anthropic/claude-sonnet-4-6", i: 11, o: 22 }] }));
  const r = await pricing(EMPTY_FEED, { override: overridePath }).resolve("anthropic/claude-sonnet-4-6");
  assert.equal(r.source, "override");
  assert.equal(r.inputPerM, 11);
});

test("an incomplete Models.dev row (no output price) falls through to the local table", async () => {
  const idx = buildIndex({
    modelsDev: { anthropic: { models: { "claude-haiku-4-5": { cost: { input: 1, output: null } } } } },
    localFallback: TABLE,
  });
  const keys = [...idx.entries()].filter(([, v]) => v.source === "local-fallback");
  assert.ok(keys.length > 0);
  assert.ok(keys.some(([k]) => k.includes("claude-haiku-4-5")));
});

test("a model in neither source stays unpriced and loud, never $0", async () => {
  const p = pricing(EMPTY_FEED);
  const r = await p.resolve("anthropic/claude-nonexistent-9");
  assert.equal(r.curated, true);
  assert.equal(r.priced, false);
  assert.equal(r.source, undefined);
  assert.equal(p.costUsd(r, { input: 1000, output: 1000 }), null, "never a $0 stand-in");
});

test("a model with no local row is never labelled local-fallback", async () => {
  const p = pricing(EMPTY_FEED);
  for (const u of TABLE.unsourced) {
    const r = await p.resolve(`${u.p}/${u.m}`);
    assert.notEqual(r.source, "local-fallback", `${u.m} has no published rate and must not read as local-fallback`);
  }
});

async function observedRow(modelsDev, provider, model) {
  const rows = [];
  const obs = createCostObserver({
    config: normalizeConfig({ costVisibility: { log: { enabled: false } } }),
    fallbackLogger: { warn() {} },
    deps: {
      eventLogger: { write: async () => {} },
      logger: { write: async (r) => rows.push(r), path: "(none)" },
      pricing: pricing(modelsDev),
      now: () => 1_800_000_000_000,
    },
  });
  await obs.handler({ provider, model, resolvedRef: `${provider}/${model}`, usage: { input: 2000, output: 1000 } });
  assert.equal(rows.length, 1);
  return rows[0];
}

test("cost row priced from the local table carries priceSource local-fallback and the table digest", async () => {
  for (const e of UNDATED) {
    const row = await observedRow(EMPTY_FEED, e.p, e.m);
    assert.equal(row.priceSource, "local-fallback", `${e.m}`);
    assert.match(row.priceVersion, /^sha256:[0-9a-f]{64}$/);
    assert.equal(row.unpriced, false);
    assert.ok(row.costUsd > 0);
  }
});

test("cost row priced from Models.dev still says models.dev, never local-fallback", async () => {
  const row = await observedRow({ anthropic: { models: { "claude-sonnet-4-6": { cost: { input: 3, output: 15 } } } } },
    "anthropic", "claude-sonnet-4-6");
  assert.equal(row.priceSource, "models.dev");
});

test("cost row for a model priced nowhere is unpriced with null cost and no price source", async () => {
  const row = await observedRow(EMPTY_FEED, "anthropic", "claude-nonexistent-9");
  assert.equal(row.unpriced, true);
  assert.equal(row.costUsd, null);
  assert.equal(row.priceSource, null);
});
