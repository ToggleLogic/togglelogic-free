/*
 * ToggleLogic (Free Tier) — dynamic public pricing for cost visibility.
 * (c) 2026 Motherboard, Inc. Source-available under the ToggleLogic Free-Tier
 * License (see LICENSE); all rights reserved.
 * PATENT PENDING. The benchmark Intelligence engine + Toggle Registry are NOT
 * in this package.
 *
 * Prices are fetched LIVE from a public, open-source source (Models.dev, MIT),
 * cached locally, and refreshed on a slow cadence — never hardcoded, never
 * fetched per-call, and NEVER fetched from any Motherboard-operated endpoint. If the
 * live source is unreachable, pricing degrades to a bundled LiteLLM snapshot
 * (MIT) so the feature never breaks. A model Models.dev does not price may be
 * priced from a small versioned local table (source "local-fallback"). Anything the curated free-tier set can't
 * price resolves as UNPRICED (loud) — never a silent $0.00.
 *
 * FREE = curated major-provider lineups (Anthropic/OpenAI/Google/xAI/Meta, and
 * Amazon Bedrock, priced per inference-profile id).
 * All-model coverage + a guaranteed-current registry is the paid tier.
 */

import { promises as fs } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { resolvePath } from "../path-utils.js";

import { candidateKeys, feedIndexKeys, isCurated, providerOf } from "./normalize-ref.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BUNDLED_FALLBACK = path.join(HERE, "pricing-fallback.json");
const LOCAL_FALLBACK = path.join(HERE, "pricing-local-fallback.json");

const MODELS_DEV_URL = "https://models.dev/api.json";
// Models.dev 403s a bare urllib/library UA (anti-bot); a browser-like UA is required.
const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 " +
  "(KHTML, like Gecko) togglelogic-cost/1.0";

// Curated first-party provider blocks are indexed FIRST so their prices win over
// aggregator re-keys of the same model.
const FIRST_PARTY = ["anthropic", "openai", "google", "xai", "togetherai", "together"];

/**
 * Build a resolution index: Map<canonKey, {inputPerM, outputPerM, source}>.
 * Priority (first-write-wins): user override > Models.dev > local fallback table
 * > bundled fallback. The local fallback table is a versioned data file used only
 * for a model Models.dev has no usable price for; its rows carry source
 * "local-fallback". Dated rows (from/until) are not indexed here: see
 * buildDatedIndex — at call time they win over the live feed inside their window.
 */
export function buildIndex({ modelsDev, fallback, localFallback, userOverride, versions = {} } = {}) {
  const idx = new Map();
  const insert = (keys, val) => {
    // A usable price requires both directions and at least one non-zero rate.
    // Half-null and 0/0 feed rows are incomplete placeholders, not priced calls.
    if (val.inputPerM == null || val.outputPerM == null) return;
    if (val.inputPerM <= 0 || val.outputPerM <= 0) return;
    // Cache-tier rates are OPTIONAL: keep them only when the source states a
    // positive rate, so `costUsd` can price cache tokens from source truth
    // instead of a proxy. A null cache rate is not an error — it just means the
    // proxy multiplier applies and the basis is reported loudly.
    const cleaned = {
      inputPerM: val.inputPerM,
      outputPerM: val.outputPerM,
      source: val.source,
      priceVersion: versions[val.source] ?? null,
      ...(Number.isFinite(val.cacheReadPerM) && val.cacheReadPerM > 0 ? { cacheReadPerM: val.cacheReadPerM } : {}),
      ...(Number.isFinite(val.cacheWritePerM) && val.cacheWritePerM > 0 ? { cacheWritePerM: val.cacheWritePerM } : {}),
    };
    for (const k of keys) if (!idx.has(k)) idx.set(k, cleaned);
  };

  // 1) deployment-supplied override (DATA) — highest priority.
  if (userOverride && typeof userOverride === "object") {
    const entries = Array.isArray(userOverride.models)
      ? userOverride.models.map((e) => [e.m ?? e.model ?? e.ref, e])
      : Object.entries(userOverride);
    for (const [ref, e] of entries) {
      if (!ref) continue;
      const inputPerM = num(e.i ?? e.input ?? e.inputPerM);
      const outputPerM = num(e.o ?? e.output ?? e.outputPerM);
      insert(feedIndexKeys("", ref), { inputPerM, outputPerM, source: "override" });
    }
  }

  // 2) Models.dev (live/cached) — curated first-party providers indexed first.
  if (modelsDev && typeof modelsDev === "object") {
    const provIds = Object.keys(modelsDev);
    const ordered = [
      ...FIRST_PARTY.filter((p) => modelsDev[p]),
      ...provIds.filter((p) => !FIRST_PARTY.includes(p)),
    ];
    for (const p of ordered) {
      const models = modelsDev[p] && modelsDev[p].models;
      if (!models || typeof models !== "object") continue;
      for (const [mid, m] of Object.entries(models)) {
        const cost = m && m.cost;
        if (!cost) continue;
        insert(feedIndexKeys(p, mid), {
          inputPerM: num(cost.input),
          outputPerM: num(cost.output),
          // Models.dev exposes cache tiers on many models; names vary, so accept
          // the common spellings. Absent → proxy multiplier applies downstream.
          cacheReadPerM: num(cost.cache_read ?? cost.cacheRead ?? cost.input_cache_read ?? cost.cached_input),
          cacheWritePerM: num(cost.cache_write ?? cost.cacheWrite ?? cost.input_cache_write),
          source: "models.dev",
        });
      }
    }
  }

  // 3) local fallback table (versioned, provider-published rates) — fills only
  // what Models.dev and the override left unpriced.
  if (localFallback && Array.isArray(localFallback.models)) {
    for (const e of localFallback.models) {
      // A dated row (from/until) is a time-limited published price; it is
      // applied only at call time by resolve(ref, { at }) and never gap-fills.
      if (isDated(e)) continue;
      insert(feedIndexKeys(e.p, e.m), {
        inputPerM: num(e.i),
        outputPerM: num(e.o),
        cacheReadPerM: num(e.cr),
        cacheWritePerM: num(e.cw),
        source: "local-fallback",
      });
    }
  }

  // 4) bundled fallback (MIT LiteLLM snapshot) — fills gaps only.
  if (fallback && Array.isArray(fallback.models)) {
    for (const e of fallback.models) {
      insert(feedIndexKeys(e.p, e.m), {
        inputPerM: num(e.i),
        outputPerM: num(e.o),
        cacheReadPerM: num(e.cr),
        cacheWritePerM: num(e.cw),
        source: "bundled",
      });
    }
  }

  return idx;
}

function isDated(e) {
  return Boolean(e && (e.from != null || e.until != null));
}

function dateMs(x) {
  if (x == null || x === "") return null;
  const t = Date.parse(String(x));
  return Number.isFinite(t) ? t : NaN;
}

/**
 * Dated local price rows: a provider-published price that holds only between
 * `from` (inclusive, optional) and `until` (exclusive, optional), e.g. an
 * introductory price that the live feed does not carry (the feed lists only the
 * later price). Applied by resolve(ref, { at }) when the call time falls inside
 * the window; outside it the normal order applies. Rows with an unparsable date
 * are ignored. Returns [{ keys:Set, fromMs, untilMs, val }].
 */
export function buildDatedIndex({ localFallback, versions = {} } = {}) {
  const out = [];
  if (!localFallback || !Array.isArray(localFallback.models)) return out;
  for (const e of localFallback.models) {
    if (!isDated(e)) continue;
    const fromMs = dateMs(e.from);
    const untilMs = dateMs(e.until);
    if (Number.isNaN(fromMs) || Number.isNaN(untilMs)) continue;
    if (fromMs != null && untilMs != null && untilMs <= fromMs) continue;
    const inputPerM = num(e.i);
    const outputPerM = num(e.o);
    if (inputPerM == null || outputPerM == null || inputPerM <= 0 || outputPerM <= 0) continue;
    const cacheReadPerM = num(e.cr);
    const cacheWritePerM = num(e.cw);
    out.push({
      keys: new Set(feedIndexKeys(e.p, e.m)),
      fromMs, untilMs,
      val: {
        inputPerM, outputPerM, source: "local-dated",
        priceVersion: versions["local-fallback"] ?? null,
        ...(Number.isFinite(cacheReadPerM) && cacheReadPerM > 0 ? { cacheReadPerM } : {}),
        ...(Number.isFinite(cacheWritePerM) && cacheWritePerM > 0 ? { cacheWritePerM } : {}),
        priceValidFrom: fromMs == null ? null : new Date(fromMs).toISOString(),
        priceValidUntil: untilMs == null ? null : new Date(untilMs).toISOString(),
      },
    });
  }
  return out;
}

/**
 * Index Models.dev input modalities under the same keys as prices, first-party
 * providers first (first-write-wins), so a ref resolves its modalities exactly
 * as it resolves its price. Map<canonKey, string[]>.
 */
export function buildModalityIndex(modelsDev) {
  const idx = new Map();
  if (!modelsDev || typeof modelsDev !== "object") return idx;
  const provIds = Object.keys(modelsDev);
  const ordered = [...FIRST_PARTY.filter((p) => modelsDev[p]), ...provIds.filter((p) => !FIRST_PARTY.includes(p))];
  for (const p of ordered) {
    for (const [mid, m] of Object.entries(modelsDev[p]?.models ?? {})) {
      const input = m?.modalities?.input;
      if (!Array.isArray(input) || !input.length) continue;
      for (const k of feedIndexKeys(p, mid)) if (!idx.has(k)) idx.set(k, [...input]);
    }
  }
  return idx;
}

function num(x) {
  if (x == null || (typeof x === "string" && x.trim() === "")) return null;
  const n = Number(x);
  return Number.isFinite(n) ? n : null;
}

/**
 * Create the pricing engine. `deps` lets tests inject fetch/clock/paths.
 */
export function createPricing(cfg = {}, fallbackLogger, deps = {}) {
  const cachePath = resolvePath(cfg.cachePath ?? "~/.openclaw/togglelogic/pricing-cache.json", deps.paths ?? null);
  const overridePath = cfg.userPriceOverridePath
    ? resolvePath(cfg.userPriceOverridePath, deps.paths ?? null)
    : "";
  const refreshMs = Math.max(1, cfg.refreshHours ?? 24) * 3600 * 1000;
  const timeoutMs = Math.max(1000, cfg.timeoutMs ?? 15000);
  const sourceUrl = cfg.sourceUrl ?? MODELS_DEV_URL;
  // Cache-token proxy multipliers, applied to the INPUT rate ONLY when the
  // source has no explicit cache-tier rate. Documented, defensible defaults:
  // cache READS bill at a discount (0.25x is the common cache-hit rate across
  // Anthropic/Google/OpenAI); cache WRITES bill at ~1x input. This replaces the
  // old "cache billed at full input rate" behaviour that overstated the
  // 2026-09-15 incident cost ~1.9x. When a proxy is used the row/receipt carry
  // cacheBasis:"input-rate-proxy" so ToggleLogic and the owner receipt reconcile
  // on ONE calculation and never silently disagree.
  const cacheReadMultiplier = Number.isFinite(cfg.cacheReadMultiplier) && cfg.cacheReadMultiplier >= 0
    ? cfg.cacheReadMultiplier : 0.25;
  const cacheWriteMultiplier = Number.isFinite(cfg.cacheWriteMultiplier) && cfg.cacheWriteMultiplier >= 0
    ? cfg.cacheWriteMultiplier : 1.0;
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const now = deps.now ?? (() => Date.now());

  let index = null;
  let dated = [];
  let modalityIndex = new Map();
  let releaseCatalog = [];
  let builtAt = 0;
  let building = null;
  let warned = false;

  function warnOnce(msg) {
    if (warned) return;
    warned = true;
    try { fallbackLogger?.warn?.(`togglelogic cost: ${msg}`); } catch { /* ignore */ }
  }

  async function loadVersioned(file) {
    try {
      const bytes = await fs.readFile(file);
      return { data: JSON.parse(bytes.toString("utf8")), version: `sha256:${createHash("sha256").update(bytes).digest("hex")}` };
    } catch { return { data: null, version: null }; }
  }
  async function loadCache() {
    try { return JSON.parse(await fs.readFile(cachePath, "utf8")); } catch { return null; }
  }
  async function saveCache(data, fetchedAt) {
    try {
      await fs.mkdir(path.dirname(cachePath), { recursive: true });
      const tmp = cachePath + ".tmp";
      await fs.writeFile(tmp, JSON.stringify({ fetchedAt, source: sourceUrl, data }));
      await fs.rename(tmp, cachePath);
    } catch (e) { warnOnce(`could not write price cache (${e?.message ?? e})`); }
  }
  async function fetchModelsDev() {
    if (typeof fetchImpl !== "function") return null;
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchImpl(sourceUrl, {
        headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
        signal: ctrl.signal,
      });
      if (!res || !res.ok) { warnOnce(`pricing source HTTP ${res && res.status}; using cache/fallback`); return null; }
      return await res.json();
    } catch (e) {
      warnOnce(`pricing source unreachable (${e?.message ?? e}); using cache/fallback`);
      return null;
    } finally { clearTimeout(t); }
  }

  async function rebuild() {
    const [fallback, localFallback, override, cache] = await Promise.all([
      loadVersioned(BUNDLED_FALLBACK), loadVersioned(deps.localFallbackPath ?? LOCAL_FALLBACK), loadVersioned(overridePath), loadCache()]);
    let modelsDev = null;
    let fetchedAt = cache?.fetchedAt ?? null;
    const cacheFresh = cache && Number.isFinite(cache.fetchedAt) && now() - cache.fetchedAt < refreshMs;
    if (cacheFresh) {
      modelsDev = cache.data;
    } else {
      modelsDev = await fetchModelsDev();
      if (modelsDev) { fetchedAt = now(); await saveCache(modelsDev, fetchedAt); }
      else if (cache && cache.data) modelsDev = cache.data; // stale cache beats nothing
    }
    releaseCatalog = Object.entries(modelsDev ?? {}).flatMap(([provider, entry]) =>
      Object.entries(entry?.models ?? {}).map(([model, data]) => ({ ref: `${provider}/${model}`, releaseDate: data?.release_date ?? null })));
    modalityIndex = buildModalityIndex(modelsDev);
    index = buildIndex({ modelsDev, fallback: fallback.data, localFallback: localFallback.data, userOverride: override.data,
      versions: { "models.dev": fetchedAt, override: override.version, bundled: fallback.version,
        "local-fallback": localFallback.version } });
    dated = buildDatedIndex({ localFallback: localFallback.data,
      versions: { "local-fallback": localFallback.version } });
    builtAt = now();
    return index;
  }

  async function ensureIndex() {
    if (index && now() - builtAt < refreshMs) return index;
    if (building) return building;
    building = rebuild().finally(() => { building = null; });
    return building;
  }

  /**
   * Resolve a price for a usage ref. Returns:
   *   { curated:false }                      -> outside the free-tier set (unpriced-loud)
   *   { curated:true, priced:false }         -> curated but no price found (unpriced-loud)
   *   { curated:true, priced:true, inputPerM, outputPerM, source, matched }
   * NEVER throws; NEVER returns a $0.00 stand-in for "unknown".
   */
  async function resolve(ref, opts = {}) {
    if (!isCurated(ref)) return { ref, provider: providerOf(ref), curated: false, priced: false };
    const idx = await ensureIndex();
    const keys = candidateKeys(ref);
    // Call-time pricing (the cost recorder passes `at`): a dated published price
    // in effect at that time wins over the live feed and the gap-fill tables. A
    // deployment override still wins over everything. Callers that pass no `at`
    // (routing estimates, approval gates) are unchanged.
    const at = Number.isFinite(opts?.at) ? opts.at : null;
    if (at != null && dated.length) {
      const first = keys.map((k) => idx.get(k)).find(Boolean);
      if (!first || first.source !== "override") {
        for (const k of keys) {
          const d = dated.find((e) => e.keys.has(k) && (e.fromMs == null || at >= e.fromMs) &&
            (e.untilMs == null || at < e.untilMs));
          if (d) {
            const v = d.val;
            return {
              ref, provider: providerOf(ref), curated: true, priced: true,
              inputPerM: v.inputPerM, outputPerM: v.outputPerM,
              ...(Number.isFinite(v.cacheReadPerM) ? { cacheReadPerM: v.cacheReadPerM } : {}),
              ...(Number.isFinite(v.cacheWritePerM) ? { cacheWritePerM: v.cacheWritePerM } : {}),
              source: v.source, priceVersion: v.priceVersion, matched: k,
              priceValidFrom: v.priceValidFrom, priceValidUntil: v.priceValidUntil,
            };
          }
        }
      }
    }
    for (const k of keys) {
      const v = idx.get(k);
      if (v) {
        return {
          ref, provider: providerOf(ref), curated: true, priced: true,
          inputPerM: v.inputPerM, outputPerM: v.outputPerM,
          ...(Number.isFinite(v.cacheReadPerM) ? { cacheReadPerM: v.cacheReadPerM } : {}),
          ...(Number.isFinite(v.cacheWritePerM) ? { cacheWritePerM: v.cacheWritePerM } : {}),
          source: v.source, priceVersion: v.priceVersion, matched: k,
        };
      }
    }
    return { ref, provider: providerOf(ref), curated: true, priced: false };
  }

  /**
   * The ONE cache-token-aware cost calculation. Cache reads and writes are
   * priced from SOURCE cache-tier rates when the feed supplies them; otherwise
   * from the input rate times a documented proxy multiplier. The returned
   * breakdown names the cache basis so every consumer (the cost log AND the
   * owner-facing receipt) reconciles on this single function instead of each
   * inventing its own cache math. Returns null (never a $0.00 stand-in) when the
   * model is unpriced.
   */
  function costBreakdown(priceInfo, usage) {
    if (!priceInfo || !priceInfo.priced) return null;
    if (priceInfo.inputPerM == null || priceInfo.outputPerM == null) return null;
    if (priceInfo.inputPerM <= 0 || priceInfo.outputPerM <= 0) return null;
    const inTok = num(usage?.input) ?? 0;
    const outTok = num(usage?.output) ?? 0;
    const cacheReadTok = num(usage?.cacheRead) ?? 0;
    const cacheWriteTok = num(usage?.cacheWrite) ?? 0;
    const inRate = priceInfo.inputPerM;
    const outRate = priceInfo.outputPerM;

    const readRateKnown = Number.isFinite(priceInfo.cacheReadPerM) && priceInfo.cacheReadPerM > 0;
    const writeRateKnown = Number.isFinite(priceInfo.cacheWritePerM) && priceInfo.cacheWritePerM > 0;
    const readRate = readRateKnown ? priceInfo.cacheReadPerM : inRate * cacheReadMultiplier;
    const writeRate = writeRateKnown ? priceInfo.cacheWritePerM : inRate * cacheWriteMultiplier;

    const inputUsd = (inTok * inRate) / 1e6;
    const outputUsd = (outTok * outRate) / 1e6;
    const cacheReadUsd = (cacheReadTok * readRate) / 1e6;
    const cacheWriteUsd = (cacheWriteTok * writeRate) / 1e6;
    const total = inputUsd + outputUsd + cacheReadUsd + cacheWriteUsd;

    const hasCache = cacheReadTok > 0 || cacheWriteTok > 0;
    const cacheRatesKnown = (cacheReadTok === 0 || readRateKnown) && (cacheWriteTok === 0 || writeRateKnown);
    const cacheBasis = !hasCache
      ? "no-cache-tokens"
      : cacheRatesKnown ? "source-cache-rate" : "input-rate-proxy";

    return {
      total, inputUsd, outputUsd, cacheReadUsd, cacheWriteUsd,
      inTok, outTok, cacheReadTok, cacheWriteTok,
      cacheReadRatePerM: hasCache ? readRate : null,
      cacheWriteRatePerM: hasCache ? writeRate : null,
      cacheBasis, cacheRatesKnown, source: priceInfo.source,
    };
  }

  /**
   * Dollar total for a resolved price + usage — the single reconciled figure.
   * Returns null when unpriced.
   */
  function costUsd(priceInfo, usage) {
    const breakdown = costBreakdown(priceInfo, usage);
    return breakdown ? breakdown.total : null;
  }

  /**
   * The model's input modalities from the catalog already in memory, or null.
   * Synchronous and never fetches: before the first index build it answers null.
   */
  function inputModalitiesSync(ref) {
    for (const k of candidateKeys(ref)) {
      const v = modalityIndex.get(k);
      if (v) return [...v];
    }
    return null;
  }

  /**
   * Load modalities from the local price cache (any age) when none are in memory
   * yet. A file read only; never fetches. Returns whether modalities are loaded.
   */
  async function loadCachedModalities() {
    if (modalityIndex.size) return true;
    const cache = await loadCache();
    if (!modalityIndex.size && cache?.data) modalityIndex = buildModalityIndex(cache.data);
    return modalityIndex.size > 0;
  }

  return {
    resolve, costUsd, costBreakdown, ensureIndex, buildIndex, buildDatedIndex, inputModalitiesSync, loadCachedModalities,
    catalog: async () => { await ensureIndex(); return releaseCatalog.map((row) => ({ ...row })); },
    cacheMultipliers: { read: cacheReadMultiplier, write: cacheWriteMultiplier },
    _paths: { cachePath, overridePath, sourceUrl },
  };
}
