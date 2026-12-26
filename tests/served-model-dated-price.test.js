/*
 * ToggleLogic (Free Tier) — served-model and dated-price cost tests (node --test, no deps).
 * (c) 2026 Motherboard, Inc. Source-available under the ToggleLogic Free-Tier
 * License (see LICENSE); all rights reserved.
 * PATENT PENDING.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createPricing } from "../src/usage/pricing.js";
import { createCostObserver } from "../src/usage/cost-observer.js";
import { normalizeConfig } from "../src/config/normalize.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TABLE = JSON.parse(readFileSync(path.join(HERE, "..", "src", "usage", "pricing-local-fallback.json"), "utf8"));
const DATED = TABLE.models.filter((e) => e.from != null || e.until != null);

const DAY = 86_400_000;
const T_IN = Date.parse("2026-12-20T12:00:00Z");   // inside the synthetic window
const T_AFTER = Date.parse("2027-01-02T00:00:00Z"); // after it
const T_BEFORE = Date.parse("2026-11-01T00:00:00Z");

// Synthetic feed: the live feed lists only the LATER price for both models.
const FEED = { openai: { models: {
  "example-fast-1": { cost: { input: 1.5, output: 9, cache_read: 0.15 } },
  "example-fast-2": { cost: { input: 1.5, output: 7.5, cache_read: 0.15 } },
  "example-other": { cost: { input: 2, output: 8 } },
} } };

function tmpFile(name, data) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "tl-dated-"));
  const f = path.join(dir, name);
  writeFileSync(f, typeof data === "string" ? data : JSON.stringify(data));
  return f;
}

// Synthetic dated table: example-fast-2 has an introductory price until 2027-01-01;
// requests under example-fast-1 are answered by example-fast-2 from 2026-12-13.
const LOCAL = { table_version: "test", models: [
  { p: "openai", m: "example-fast-2", i: 0.75, o: 3.75, cr: 0.075, until: "2027-01-01T00:00:00Z" },
  { p: "openai", m: "example-fast-1", i: 0.75, o: 3.75, cr: 0.075, from: "2026-12-13T00:00:00Z", until: "2027-01-01T00:00:00Z" },
  { p: "openai", m: "example-bad-date", i: 1, o: 1, until: "not-a-date" },
] };

function pricing({ feed = FEED, local = LOCAL, override, now = T_IN } = {}) {
  return createPricing(
    { cachePath: path.join(os.tmpdir(), `tl-dp-${Math.random().toString(36).slice(2)}.json`), refreshHours: 24,
      ...(override ? { userPriceOverridePath: tmpFile("override.json", override) } : {}) },
    { warn() {} },
    { fetchImpl: async () => ({ ok: true, json: async () => feed }), now: () => now,
      localFallbackPath: tmpFile("local.json", local) },
  );
}

async function observe(event, { now = T_IN, ...opts } = {}) {
  const rows = [];
  const obs = createCostObserver({
    config: normalizeConfig({ costVisibility: { log: { enabled: false } } }),
    fallbackLogger: { warn() {} },
    deps: {
      eventLogger: { write: async () => {} },
      logger: { write: async (r) => rows.push(r), path: "(none)" },
      pricing: pricing({ now, ...opts }),
      now: () => now,
      hostname: () => "test-host",
    },
  });
  await obs.handler(event);
  assert.equal(rows.length, 1);
  return rows[0];
}

const near = (a, b) => Math.abs(a - b) < 1e-9;

test("dated price applies at call time inside its window and wins over the live feed", async () => {
  const p = pricing();
  const r = await p.resolve("openai/example-fast-2", { at: T_IN });
  assert.equal(r.source, "local-dated");
  assert.equal(r.inputPerM, 0.75); assert.equal(r.outputPerM, 3.75); assert.equal(r.cacheReadPerM, 0.075);
  assert.equal(r.priceValidUntil, "2027-01-01T00:00:00.000Z");
  assert.equal(r.priceValidFrom, null);
  assert.match(r.priceVersion, /^sha256:[0-9a-f]{64}$/);
});

test("outside the window, and with no call time, the normal price order applies (routing estimates unchanged)", async () => {
  const p = pricing();
  for (const at of [T_AFTER, undefined]) {
    const r = await p.resolve("openai/example-fast-2", at === undefined ? {} : { at });
    assert.equal(r.source, "models.dev"); assert.equal(r.inputPerM, 1.5); assert.equal(r.outputPerM, 7.5);
  }
  const before = await p.resolve("openai/example-fast-1", { at: T_BEFORE }); // before `from`
  assert.equal(before.source, "models.dev"); assert.equal(before.outputPerM, 9);
  const inside = await p.resolve("openai/example-fast-1", { at: T_IN });
  assert.equal(inside.source, "local-dated");
  assert.equal(inside.priceValidFrom, "2026-12-13T00:00:00.000Z");
});

test("a dated row never fills a gap outside its window, and a row with a bad date is ignored", async () => {
  const p = pricing({ feed: { openai: { models: {} } } });
  assert.equal((await p.resolve("openai/example-fast-2", { at: T_AFTER })).priced, false);
  assert.equal((await p.resolve("openai/example-fast-2")).priced, false);
  assert.equal((await p.resolve("openai/example-fast-2", { at: T_IN })).priced, true);
  assert.equal((await p.resolve("openai/example-bad-date", { at: T_IN })).priced, false);
});

test("a deployment override still wins over a dated price", async () => {
  const p = pricing({ override: { "openai/example-fast-2": { input: 5, output: 6 } } });
  const r = await p.resolve("openai/example-fast-2", { at: T_IN });
  assert.equal(r.source, "override"); assert.equal(r.inputPerM, 5);
});

// A provider that reports cached tokens INSIDE its prompt count: the host passes
// input = prompt − cached and cacheRead = cached. Free prices the two buckets once
// each — the cached part at the cache rate, never again at the input rate.
test("prompt-includes-cached usage: each token is priced once (input excludes cached)", async () => {
  const prompt = 85_124, cached = 56_708, out = 246;
  const row = await observe({ provider: "openai", model: "example-fast-2", resolvedRef: "openai/example-fast-2",
    usage: { input: prompt - cached, output: out, cacheRead: cached, cacheWrite: 0 } });
  const expect = ((prompt - cached) * 0.75 + cached * 0.075 + out * 3.75) / 1e6;
  assert.ok(near(row.costUsd, Math.round(expect * 1e6) / 1e6), `${row.costUsd} vs ${expect}`);
  assert.equal(row.inputTok, prompt - cached);
  assert.equal(row.cacheReadTok, cached);
  assert.equal(row.cacheBasis, "source-cache-rate");
  assert.equal(row.priceSource, "local-dated");
  assert.equal(row.priceValidUntil, "2027-01-01T00:00:00.000Z");
  // The same usage on a call after the window bills at the later live price.
  const later = await observe({ provider: "openai", model: "example-fast-2", resolvedRef: "openai/example-fast-2",
    usage: { input: prompt - cached, output: out, cacheRead: cached, cacheWrite: 0 } }, { now: T_AFTER });
  assert.ok(near(later.costUsd, Math.round(((prompt - cached) * 1.5 + cached * 0.15 + out * 7.5) / 1e6 * 1e6) / 1e6));
  assert.equal(later.priceValidUntil, undefined);
});

test("served model: a provider that answers under another model version is priced at that model", async () => {
  const usage = { input: 10_000, output: 1_000, cacheRead: 100_000, cacheWrite: 0 };
  const ev = { provider: "openai", model: "example-fast-1", resolvedRef: "openai/example-fast-1", usage,
    lastAssistant: { role: "assistant", provider: "openai", model: "example-fast-1", responseModel: "example-fast-2" } };
  const after = await observe(ev, { now: T_AFTER });
  assert.equal(after.servedModel, "example-fast-2");
  assert.equal(after.pricedRef, "openai/example-fast-2");
  assert.equal(after.resolvedRef, "openai/example-fast-1", "routing identity is the requested model");
  assert.equal(after.outputPerM, 7.5, "served model's live price, not the requested model's 9");
  const inside = await observe(ev);
  assert.equal(inside.priceSource, "local-dated"); assert.equal(inside.outputPerM, 3.75);
});

test("served model: same model (dated snapshot) or another message's model changes nothing", async () => {
  const usage = { input: 10_000, output: 1_000 };
  const base = { provider: "openai", model: "example-other", resolvedRef: "openai/example-other", usage };
  const plain = await observe(base);
  const snapshot = await observe({ ...base, lastAssistant: { provider: "openai", model: "example-other", responseModel: "example-other-2026-03-05" } });
  assert.deepEqual(snapshot, plain);
  const stale = await observe({ ...base, lastAssistant: { provider: "openai", model: "example-fast-1", responseModel: "example-fast-2" } });
  assert.deepEqual(stale, plain, "a last message from a different requested model is not this call");
  const otherProvider = await observe({ ...base, lastAssistant: { provider: "xai", model: "example-other", responseModel: "example-fast-2" } });
  assert.deepEqual(otherProvider, plain);
});

test("served model with no price falls back to the requested model's price and says what was served", async () => {
  const row = await observe({ provider: "openai", model: "example-other", resolvedRef: "openai/example-other",
    usage: { input: 1000, output: 1000 },
    lastAssistant: { provider: "openai", model: "example-other", responseModel: "example-unpriced-9" } });
  assert.equal(row.servedModel, "example-unpriced-9");
  assert.equal(row.pricedRef, undefined);
  assert.equal(row.inputPerM, 2);
});

test("shipped table: every dated row has a valid window, a source page, and applies only inside it", async () => {
  assert.ok(DATED.length > 0);
  const p = createPricing({ cachePath: path.join(os.tmpdir(), `tl-dpt-${Math.random()}.json`) }, { warn() {} },
    { fetchImpl: async () => ({ ok: true, json: async () => ({}) }), now: () => T_IN });
  for (const e of DATED) {
    const from = e.from == null ? null : Date.parse(e.from);
    const until = e.until == null ? null : Date.parse(e.until);
    assert.ok(from == null || Number.isFinite(from), `${e.m} from`);
    assert.ok(until == null || Number.isFinite(until), `${e.m} until`);
    assert.ok(from == null || until == null || until > from, `${e.m} window`);
    assert.match(e.source_url, /^https:\/\//); assert.match(e.retrieved, /^\d{4}-\d{2}-\d{2}$/);
    const at = until != null ? until - DAY : from + DAY;
    const r = await p.resolve(`${e.p}/${e.m}`, { at });
    assert.equal(r.source, "local-dated", `${e.m} inside`);
    assert.equal(r.inputPerM, e.i); assert.equal(r.outputPerM, e.o);
    if (until != null) assert.notEqual((await p.resolve(`${e.p}/${e.m}`, { at: until })).source, "local-dated", `${e.m} until is exclusive`);
    if (from != null) assert.notEqual((await p.resolve(`${e.p}/${e.m}`, { at: from - 1 })).source, "local-dated", `${e.m} before from`);
  }
});
