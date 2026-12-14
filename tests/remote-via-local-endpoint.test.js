/*
 * ToggleLogic (Free Tier) — a hosted provider reached through a local endpoint is priced as remote; local engines stay zero cost (node --test, no deps).
 * (c) 2026 Motherboard, Inc. Source-available under the ToggleLogic Free-Tier
 * License (see LICENSE); all rights reserved.
 * PATENT PENDING.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isLocalProvider, DEFAULT_REMOTE_PROVIDERS } from "../src/usage/events.js";
import { createCostObserver } from "../src/usage/cost-observer.js";
import { createPricing } from "../src/usage/pricing.js";
import { normalizeConfig } from "../src/config/normalize.js";

const manifest = JSON.parse(fs.readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));
const LOCAL_TABLE = JSON.parse(fs.readFileSync(new URL("../src/usage/pricing-local-fallback.json", import.meta.url), "utf8"));
const MODELS_DEV = JSON.parse(fs.readFileSync(new URL("./fixtures/models-dev/bedrock-ergo-excerpt.json", import.meta.url), "utf8"));
const LOOPBACK = "http://127.0.0.1:8080";
const close = (a, b) => Math.abs(a - b) < 1e-9;

// Pricing with no reachable feed: only the versioned local table and the bundled snapshot.
function offlinePricing(t, feed = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tl-remote-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fetchImpl = feed ? async () => ({ ok: true, json: async () => feed }) : async () => { throw new Error("offline"); };
  return createPricing({ cachePath: path.join(dir, "pricing-cache.json") }, null, { fetchImpl, now: () => 1_800_000_000_000 });
}

function observer(t, { config = {}, hostConfig = {}, pricing }) {
  const rows = [];
  const obs = createCostObserver({
    config: normalizeConfig({ costVisibility: { attribution: { deploymentId: "test" }, log: { enabled: false }, ...config } }),
    hostConfig, audit: { emit: async () => {} }, requestCorrelation: { lookup: () => ({ requestId: "tl-test-1" }) },
    deps: { logger: { write: async (row) => rows.push(row) }, eventLogger: { write: async () => {} }, pricing },
  });
  t.after(async () => { await obs.flushBalances(); await obs.events.flush(); });
  return { rows, observe: async (event) => { await obs.handler(event); await obs.flushBalances(); return rows.filter((r) => r.kind === "call").at(-1); } };
}

const bedrockBehindLoopback = { models: { providers: { "amazon-bedrock": { baseUrl: LOOPBACK } } } };
// The live shape of one explicit-model turn through the relay.
const ergoUsage = { input: 4, output: 115, cacheRead: 0, cacheWrite: 23563 };

test("Ollama on localhost stays an explicit $0 local-zero-cost row (unchanged)", async (t) => {
  for (const hostConfig of [{}, { models: { providers: { ollama: { baseUrl: "http://localhost:11434" } } } }]) {
    const o = observer(t, { hostConfig, pricing: offlinePricing(t) });
    const row = await o.observe({ provider: "ollama", model: "llama-local", usage: { input: 100, output: 10 } });
    assert.equal(row.costUsd, 0);
    assert.equal(row.costBasis, "local-zero-cost");
    assert.equal(row.invoiceEligible, false);
    assert.equal(row.invoiceEligibleReason, "local-zero-cost");
  }
  // An unmarked provider on a loopback baseUrl (LM Studio, a local server) is still local.
  const o = observer(t, { hostConfig: { models: { providers: { "my-local": { baseUrl: "http://127.0.0.1:1234/v1" } } } }, pricing: offlinePricing(t) });
  const row = await o.observe({ provider: "my-local", model: "m", usage: { input: 10, output: 10 } });
  assert.equal(row.costBasis, "local-zero-cost");
});

test("the loopback rule is unchanged for unmarked providers; a marked provider is never local", () => {
  for (const baseUrl of ["http://localhost:1234/v1", "http://127.0.0.1/v1", "http://[::1]:8000/v1"]) {
    const hostConfig = { models: { providers: { relay: { baseUrl }, "amazon-bedrock": { baseUrl } } } };
    assert.equal(isLocalProvider("relay", [], hostConfig), true, baseUrl);
    assert.equal(isLocalProvider("amazon-bedrock", [], hostConfig), false, baseUrl);
    assert.equal(isLocalProvider("amazon-bedrock", [], hostConfig, []), true, "an explicit empty marker list restores the loopback rule");
    assert.equal(isLocalProvider("relay", [], hostConfig, ["relay"]), false, "a deployment may mark its own provider");
  }
  assert.deepEqual([...DEFAULT_REMOTE_PROVIDERS], ["amazon-bedrock"]);
  assert.equal(isLocalProvider("ollama", ["ollama"], {}), true);
});

test("amazon-bedrock behind a loopback relay is priced per profile with cache writes (US 1.10/3.30, cache write 1.375 per M)", async (t) => {
  for (const feed of [null, MODELS_DEV]) {
    const o = observer(t, { hostConfig: bedrockBehindLoopback, pricing: offlinePricing(t, feed) });
    const row = await o.observe({ provider: "amazon-bedrock", model: "us.amazon.ergo-1.0", usage: ergoUsage });
    const label = feed ? "models.dev" : "local table";
    assert.equal(row.costBasis, "public-rate-estimate", label);
    assert.equal(row.priced, true);
    assert.equal(row.inputPerM, 1.1);
    assert.equal(row.outputPerM, 3.3);
    assert.equal(row.cacheWritePerM, 1.375);
    assert.equal(row.cacheBasis, "source-cache-rate");
    assert.equal(row.priceSource, feed ? "models.dev" : "local-fallback");
    const expected = (4 * 1.1 + 115 * 3.3 + 23563 * 1.375) / 1e6;
    assert.ok(close(row.costUsd, Math.round(expected * 1e6) / 1e6), `${label}: ${row.costUsd} vs ${expected}`);
    assert.ok(row.costUsd > 0.03, "a real cost, not $0");
    assert.ok(close(row.cacheWriteUsd, Math.round(23563 * 1.375) / 1e6));
  }
});

test("the global profile prices 1.00/3.00 per M with cache writes at 1.25 per M", async (t) => {
  const o = observer(t, { hostConfig: bedrockBehindLoopback, pricing: offlinePricing(t) });
  const row = await o.observe({ provider: "amazon-bedrock", model: "global.amazon.ergo-1.0", usage: { input: 1_000_000, output: 1_000_000, cacheWrite: 1_000_000, cacheRead: 1_000_000 } });
  assert.equal(row.inputPerM, 1);
  assert.equal(row.outputPerM, 3);
  assert.equal(row.cacheWritePerM, 1.25);
  assert.equal(row.cacheReadPerM, 0.03);
  assert.ok(close(row.costUsd, 1 + 3 + 1.25 + 0.03));
});

test("opting out (remoteProviders: []) books bedrock behind loopback as local again", async (t) => {
  const o = observer(t, { config: { remoteProviders: [] }, hostConfig: bedrockBehindLoopback, pricing: offlinePricing(t) });
  const row = await o.observe({ provider: "amazon-bedrock", model: "us.amazon.ergo-1.0", usage: ergoUsage });
  assert.equal(row.costBasis, "local-zero-cost");
});

test("the Ergo rows in the local table cite the provider's own page", () => {
  const rows = LOCAL_TABLE.models.filter((r) => r.p === "amazon-bedrock");
  assert.deepEqual(rows.map((r) => r.m).sort(), ["global.amazon.ergo-1.0", "us.amazon.ergo-1.0"]);
  for (const r of rows) {
    assert.match(r.source_url, /^https:\/\/aws\.amazon\.com\//);
    assert.match(r.retrieved, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(r.cw > r.i, "cache writes are billed above the input rate");
  }
});

test("config: remoteProviders defaults to amazon-bedrock, is lower-cased, an explicit array replaces it; declared in configSchema", () => {
  assert.deepEqual(normalizeConfig({}).costVisibility.remoteProviders, ["amazon-bedrock"]);
  assert.deepEqual(normalizeConfig({ costVisibility: { remoteProviders: [" My-Relay ", "amazon-bedrock"] } }).costVisibility.remoteProviders, ["my-relay", "amazon-bedrock"]);
  assert.deepEqual(normalizeConfig({ costVisibility: { remoteProviders: [] } }).costVisibility.remoteProviders, []);
  const cv = manifest.configSchema.properties.costVisibility;
  assert.equal(cv.properties.remoteProviders.type, "array");
  assert.equal(cv.properties.remoteProviders.items.type, "string");
  assert.equal(cv.properties.localProviders.type, "array");
});
