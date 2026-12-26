/*
 * ToggleLogic (Free Tier) — cost-visibility observer.
 * (c) 2026 Motherboard, Inc. Source-available under the ToggleLogic Free-Tier
 * License (see LICENSE); all rights reserved.
 * PATENT PENDING.
 *
 * Subscribes to the core `llm_output` hook (post-completion, OBSERVE-ONLY),
 * prices each call from dynamic public data (see pricing.js), and records the
 * dollar cost — writing a per-call row and a periodic loud summary to the
 * plugin's own cost log. It never blocks, halts, downgrades, or mutates a call
 * (llm_output is void-typed): reporting only. Enforcement is a paid capability.
 */

import { createUsageEvents, isLocalProvider } from "./events.js";
import { deriveLineage, billingFields } from "./ledger-row.js";
import { createBalances } from "./balances.js";
import { createBudgetTracker } from "./budgets.js";
import { createPricing } from "./pricing.js";
import { createTally } from "./cost-tally.js";
import { createLogger } from "../observability/logger.js";
import { jobTag } from "./job-tag.js";
import { candidateKeys } from "./normalize-ref.js";
import { hostname } from "node:os";

function num(x) { const n = Number(x); return Number.isFinite(n) ? n : 0; }
function round6(n) { return Math.round((Number(n) || 0) * 1e6) / 1e6; }

export function createCostObserver({ config, hostConfig, audit, fallbackLogger, requestCorrelation = null, usageEvents = null, deps = {} } = {}) {
  const cv = config.costVisibility;
  const now = deps.now ?? (() => Date.now());
  const pricing = deps.pricing ?? createPricing(cv.pricing, fallbackLogger, deps);
  const tally = deps.tally ?? createTally({ now });
  const costLog =
    deps.logger ??
    createLogger(
      { enabled: cv.log.enabled, path: cv.log.path, rotateSizeMb: cv.log.rotateSizeMb },
      fallbackLogger,
      { paths: deps.paths ?? null }
    );
  const summaryEvery = Math.max(1, cv.summaryEveryCalls ?? 20);
  let calls = 0;
  const configuredDeploymentId = cv.attribution && cv.attribution.deploymentId;
  const deploymentId = configuredDeploymentId || safeHostname(deps.hostname);
  const costCenter = (cv.attribution && cv.attribution.costCenter) || null;

  const events = usageEvents ?? createUsageEvents({
    config: cv.events, audit, fallbackLogger, deploymentId, costCenter,
    logger: deps.eventLogger, now, paths: deps.paths ?? null,
  });

  const budgets = createBudgetTracker({ config: cv.budgets, ledgerPath: costLog.path,
    enabled: cv.log.enabled, costLog, events, deploymentId, now, fallbackLogger });

  const balances = createBalances({ config: cv.balances, ledgerPath: costLog.path, events, deploymentId, costCenter, now, paths: deps.paths ?? null });
  // Replay completes before this observer appends its first live call, avoiding
  // double counting a row that is both on disk and delivered incrementally.
  const balanceReady = cv.log.enabled && costLog.path ? balances.start().catch(() => {
    fallbackLogger?.warn?.("togglelogic balance: startup replay failed");
  }) : Promise.resolve();
  let balanceQueue = balanceReady;
  function writeCall(row) {
    const write = budgets.write(row);
    balanceQueue = balanceQueue.then(async () => {
      await write;
      if (cv.log.enabled && costLog.path) {
        await balances.record(row);
        await balances.check({ requestId: row.requestId, requestIdReason: row.requestIdReason });
      }
    }).catch(() => { fallbackLogger?.warn?.("togglelogic balance: estimate update failed; inspect balance history and ledger"); });
  }

  function safeHostname(hostnameFn = hostname) {
    try {
      const value = String(hostnameFn() || "").trim().toLowerCase();
      return /^[a-z0-9][a-z0-9._-]{0,63}$/.test(value) ? value : "unknown";
    } catch {
      return "unknown";
    }
  }

  function refOf(event) {
    if (event && event.resolvedRef) return event.resolvedRef;
    if (event && event.provider && event.model) return `${event.provider}/${event.model}`;
    return (event && (event.model || event.provider)) || "unknown";
  }

  // The model the provider reports it actually SERVED, when the host passes it
  // (the attempt's last assistant message, for this provider and requested
  // model) and it is a different model from the one requested — not merely a
  // dated snapshot of it. A provider that answers a request under another model
  // version bills that model's price. null when absent or the same model.
  function servedRefOf(event, provider, ref) {
    const a = event?.lastAssistant;
    let served = null;
    if (a && typeof a.responseModel === "string" && a.responseModel.trim()) {
      const sameProvider = a.provider == null || a.provider === provider;
      const sameRequest = a.model == null || event?.model == null || a.model === event.model;
      if (sameProvider && sameRequest) served = a.responseModel.trim();
    }
    if (!served && typeof event?.responseModel === "string" && event.responseModel.trim()) served = event.responseModel.trim();
    if (!served) return null;
    const servedRef = served.includes("/") ? served : `${provider}/${served}`;
    const requested = new Set(candidateKeys(ref));
    if (candidateKeys(servedRef).some((k) => requested.has(k))) return null;
    return servedRef;
  }

  function emitSummary() {
    try {
      const sum = tally.summarize();
      budgets.write({
        schema: "togglelogic.fleet-usage.v1",
        kind: "summary",
        requestId: null,
        requestIdReason: "aggregate-summary",
        ts: new Date(now()).toISOString(),
        deploymentId,
        costCenter,
        line: tally.loudLine(sum),
        ...sum,
      }).catch(() => {});
    } catch { /* ignore */ }
  }

  /**
   * OBSERVE-ONLY llm_output handler. Always resolves to `undefined` (the hook is
   * void-typed; nothing it returns can affect the call). Never throws into the
   * gateway; a pricing/logging failure is swallowed.
   */
  async function handler(event, context) {
    try {
      // Capture before pricing awaits: another routing hook may run meanwhile.
      const correlation = requestCorrelation?.lookup(event, context) ?? {
        requestId: null, requestIdReason: "routing-correlation-unavailable",
      };
      const ts = now();
      const ref = refOf(event);
      const provider = event?.provider || (ref.includes("/") ? ref.split("/")[0] : "unknown");
      // Free 2.4.0: a configured local provider is EXPLICITLY priced at $0 (basis
      // "local-zero-cost") — a real, visible $0 ledger row, distinct from both a
      // hosted priced estimate and the loud hosted-unpriced path. Local inference
      // has no provider invoice, so it is not subject to the usage-validity gate
      // below (which guards against a false $0 on a priced HOSTED model).
      // 2.6.1: a provider in `costVisibility.remoteProviders` is hosted and paid
      // even behind a loopback baseUrl (a local relay), so it is priced normally.
      const local = isLocalProvider(provider, cv.localProviders, hostConfig, cv.remoteProviders);
      const usage = (event && event.usage) || {};
      const inTok = num(usage.input);
      const outTok = num(usage.output);
      const cacheReadTok = num(usage.cacheRead);
      const cacheWriteTok = num(usage.cacheWrite);
      const cacheTok = cacheReadTok + cacheWriteTok;

      // Price at the call time (a dated published price may apply) and, when the
      // provider served a different model than requested, at that model's price.
      const servedRef = local ? null : servedRefOf(event, provider, ref);
      let price = null;
      let pricedRef = ref;
      if (!local && servedRef) {
        const servedPrice = await pricing.resolve(servedRef, { at: ts });
        if (servedPrice && servedPrice.priced) { price = servedPrice; pricedRef = servedRef; }
      }
      if (!local && !price) price = await pricing.resolve(ref, { at: ts });
      let priced = local ? true : !!(price && price.priced);
      // USAGE VALIDITY GATE (2026-08-02): a numeric dollar cost is trustworthy only when
      // the call actually reported finite input AND output token counts. Absent or
      // non-finite usage on a PRICED model is a false $0.00 waiting to happen — the old
      // code took the priced branch and wrote costUsd: 0.00, indistinguishable from a
      // genuine zero. It must take a LOUD path instead, distinct from both a real cost and
      // a missing price. Three outcomes, not two. (cacheRead/cacheWrite stay optional —
      // absent cache is normal and never gates the cost.)
      const usageValid =
        [usage.input, usage.output].every((value) =>
          (typeof value === "number" || (typeof value === "string" && value.trim() !== "")) &&
          Number.isFinite(Number(value)) && Number(value) >= 0) &&
        inTok + outTok + cacheReadTok + cacheWriteTok > 0;
      let costed = !local && priced && usageValid;
      // Single reconciled cost math (cache-token aware) shared with the receipt.
      // Fall back to costUsd for minimal pricing deps that predate costBreakdown.
      let breakdown = null;
      if (costed) {
        if (typeof pricing.costBreakdown === "function") {
          breakdown = pricing.costBreakdown(price, usage);
        } else {
          const total = pricing.costUsd(price, usage);
          breakdown = Number.isFinite(total)
            ? { total, cacheBasis: "unavailable", cacheReadUsd: 0, cacheWriteUsd: 0, cacheReadRatePerM: null, cacheWriteRatePerM: null }
            : null;
        }
      }
      const cost = breakdown ? breakdown.total : null;
      if (costed && (!Number.isFinite(cost) || cost < 0)) { priced = false; costed = false; }
      const usageMissing = !local && priced && !usageValid;

      const row = {
        schema: "togglelogic.fleet-usage.v1",
        kind: "call",
        ...correlation,
        // 2.7.0-rc.1: optional session/job tag from the host context, on every
        // call row (null-requestId rows included) when the host supplies it.
        ...jobTag(context, event),
        ts: new Date(ts).toISOString(),
        deploymentId,
        costCenter,
        provider,
        model: event?.model ?? null,
        resolvedRef: ref,
        ...deriveLineage(ref),
        // Only when the provider reported serving a different model: what it
        // served and which ref was priced. Absent otherwise (row shape unchanged).
        ...(servedRef ? { servedModel: servedRef.split("/").slice(1).join("/") } : {}),
        ...(pricedRef !== ref ? { pricedRef } : {}),
        costUsd: null,
        priceSource: price?.source ?? null,
        priceVersion: price?.priceVersion ?? null,
        priced, unpriced: !priced, usageMissing,
        ...billingFields({ priced, usageMissing, billableDeployment: cv.attribution?.billable !== false,
          invoiceEstimates: cv.attribution?.invoiceEstimates === true }),
        inputTok: inTok,
        outputTok: outTok,
        cacheTok,
        cacheReadTok,
        cacheWriteTok,
      };
      if (local) {
        // EXPLICIT, VISIBLE $0 for a configured local provider. Distinct basis so
        // the ledger shows a real $0 row — never confused with a hosted priced
        // estimate, and never the loud hosted-unpriced path. Local inference has no
        // provider invoice, so it is not invoice-eligible.
        row.costUsd = 0;
        row.priced = true;
        row.unpriced = false;
        row.usageMissing = false;
        row.costBasis = "local-zero-cost";
        row.invoiceEligible = false;
        row.invoiceEligibleReason = "local-zero-cost";
      } else if (costed) {
        row.costUsd = round6(cost);
        // Public price-card math is attribution evidence, not a provider invoice.
        // Invoice eligibility comes only from billingFields(): off by default,
        // or the deployment owner's explicit opt-in (attribution.invoiceEstimates),
        // always labeled public-rate-estimate. Reconciliation may replace it later.
        row.costBasis = "public-rate-estimate";
        row.inputPerM = price.inputPerM;
        row.outputPerM = price.outputPerM;
        // A dated published price names its window (absent for undated prices).
        if (price.priceValidFrom) row.priceValidFrom = price.priceValidFrom;
        if (price.priceValidUntil) row.priceValidUntil = price.priceValidUntil;
        // Cache-token basis is stated LOUDLY so the log and the owner receipt
        // (both derived from pricing.costBreakdown) reconcile on one number and
        // never silently diverge. "input-rate-proxy" flags a source without an
        // explicit cache-tier rate; "source-cache-rate" is provider-stated.
        row.cacheBasis = breakdown.cacheBasis;
        row.cacheReadUsd = round6(breakdown.cacheReadUsd);
        row.cacheWriteUsd = round6(breakdown.cacheWriteUsd);
        if (Number.isFinite(breakdown.cacheReadRatePerM)) row.cacheReadPerM = breakdown.cacheReadRatePerM;
        if (Number.isFinite(breakdown.cacheWriteRatePerM)) row.cacheWritePerM = breakdown.cacheWriteRatePerM;
      } else if (priced) {
        // LOUD: the model IS priced, but usage is absent/non-finite — record it as
        // explicitly usage-missing, NEVER as costUsd: 0. Distinct reason from unpriced so
        // the two failure modes stay diagnosable.
        row.priced = true;
        row.unpriced = false;
        row.usageMissing = true;
        row.reason = "priced-but-usage-missing";
        row.invoiceEligible = false;
      } else {
        // LOUD-FAIL: an unpriced call is recorded as explicitly unpriced with its
        // token count — NEVER as costUsd: 0.
        row.priced = false;
        row.unpriced = true;
        row.reason = price?.curated === false ? "outside-price-coverage" : "no-price-in-source";
        row.invoiceEligible = false;
      }
      await balanceReady;
      writeCall(row);
      tally.record({ ts, ref, provider, inputTok: inTok, outputTok: outTok, cacheTok,
        priced: local || costed, usageMissing: !local && priced && !usageValid, costUsd: local ? 0 : cost });
      if (row.unpriced && !local) {
        void events.emit("model_unpriced", { ts, provider, model: event?.model, resolvedRef: ref,
          reason: row.reason, requestId: correlation.requestId });
      } else if (row.usageMissing) {
        void events.emit("usage_missing", { ts, provider, model: event?.model, resolvedRef: ref,
          calls: 1, requestId: correlation.requestId });
      }

      if (++calls % summaryEvery === 0) emitSummary();
    } catch (e) {
      try { fallbackLogger?.warn?.(`togglelogic cost: observe error (${e?.message ?? e})`); } catch { /* ignore */ }
    }
    return undefined; // observe-only — cannot block/halt/downgrade a call
  }

  // Warm the price index at startup so the first observed call is fast (and so a
  // per-call fetch never happens — cached + refreshed on a slow cadence).
  function warm() { try { return pricing.ensureIndex().catch(() => {}); } catch { return Promise.resolve(); } }

  return { handler, emitSummary, warm, tally, pricing, costLog, events, budgets, balances, flushBalances: () => balanceQueue, logPath: costLog.path, deploymentId, costCenter };
}
