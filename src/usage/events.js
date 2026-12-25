/*
 * ToggleLogic (Free Tier) — append-only cost events for host subscribers.
 * (c) 2026 Motherboard, Inc. Source-available under the ToggleLogic Free-Tier
 * License (see LICENSE); all rights reserved.
 * PATENT PENDING.
 */
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { createLogger } from "../observability/logger.js";
import { EVENTS, OUTCOMES } from "../audit/audit-events.js";
import { REFUSAL_REASONS, PROVIDER_AVAILABLE_REASONS, refusalClassOf } from "./provider-refusal.js";

const TYPES = new Set([EVENTS.MODEL_UNPRICED, EVENTS.USAGE_MISSING, EVENTS.BUDGET_THRESHOLD_CROSSED, "provider_unavailable", "provider_available", "provider_balance_low", "fallback_unresolved", "audit_write_failed"]);
const ISO = (value) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}T[0-9:.]+Z$/.test(value) ? value : null;
const COUNT = (value) => Number.isInteger(value) && value >= 0 ? value : 0;

// 2.6.1: hosted, paid providers that a deployment may reach through a local
// endpoint (a relay on loopback). A provider named here is never local,
// whatever its baseUrl, and is priced through the normal registry path. The
// loopback rule below is unchanged for every provider not named here.
export const DEFAULT_REMOTE_PROVIDERS = Object.freeze(["amazon-bedrock"]);

export function isLocalProvider(provider, localProviders = ["ollama", "lmstudio", "llamacpp", "vllm-local"], hostConfig = {}, remoteProviders = DEFAULT_REMOTE_PROVIDERS) {
  const id = String(provider).toLowerCase();
  if (Array.isArray(remoteProviders) && remoteProviders.includes(id)) return false;
  if (localProviders.includes(id)) return true;
  try {
    const host = new URL(hostConfig?.models?.providers?.[provider]?.baseUrl).hostname.toLowerCase();
    return ["localhost", "127.0.0.1", "[::1]"].includes(host);
  } catch { return false; }
}

function period(event, ts) {
  return ts.slice(0, event === EVENTS.MODEL_UNPRICED ? 10 : 13);
}

/**
 * Fixed payload allowlist: never copy provider errors, credentials, URLs, or
 * arbitrary event properties. Identity fields must be portable identifiers.
 */
function identifier(value) {
  return typeof value === "string" && /^[a-z0-9][a-z0-9._:/@+-]{0,255}$/i.test(value)
    && !value.includes("://") && !value.includes("@") ? value : null;
}

export function eventEnvelope({ deploymentId, costCenter, requestId, requestIdReason } = {}) {
  const id = identifier(requestId);
  return { deploymentId: identifier(deploymentId), costCenter: identifier(costCenter), requestId: id,
    ...(!id ? { requestIdReason: identifier(requestIdReason) ?? "request-correlation-unavailable" } : {}) };
}

export function createUsageEvents({ config = {}, audit, fallbackLogger, deploymentId, costCenter,
  logger, now = () => Date.now(), paths = null } = {}) {
  const log = logger ?? createLogger({
    path: config.path ?? "~/.openclaw/logs/togglelogic-events.jsonl",
    rotateSizeMb: config.rotateSizeMb ?? 50,
  }, fallbackLogger, { paths });
  const seen = new Map();
  let queue = Promise.resolve();
  let loaded = false;

  function key(row) {
    if (row.event === EVENTS.BUDGET_THRESHOLD_CROSSED) return JSON.stringify([row.event, row.deploymentId, row.month, row.thresholdPct]);
    return JSON.stringify([row.event, row.deploymentId, row.costCenter, row.resolvedRef, period(row.event, row.ts)]);
  }
  function remember(row) { seen.set(key(row), { day: row.ts.slice(0, 10), month: row.month ?? null }); }

  // Recover first-only suppression across restarts from retained event files.
  // Retention beyond the current file and five rotations belongs to the host.
  async function load() {
    if (loaded) return;
    loaded = true;
    if (!log.path) return;
    const today = new Date(now()).toISOString().slice(0, 10);
    for (const suffix of ["", ".1", ".2", ".3", ".4", ".5"]) {
      const input = createReadStream(log.path + suffix, { encoding: "utf8" });
      const lines = createInterface({ input, crlfDelay: Infinity });
      try {
        for await (const line of lines) {
          try {
            const row = JSON.parse(line);
            if (row.schema === "togglelogic.event.v1" && TYPES.has(row.event) &&
              typeof row.ts === "string" && (row.event === EVENTS.BUDGET_THRESHOLD_CROSSED
                ? typeof row.month === "string" : row.ts.slice(0, 10) === today)) remember(row);
          } catch { /* An interrupted tail must not hide later valid records. */ }
        }
      } catch (error) {
        if (error.code !== "ENOENT") fallbackLogger?.warn?.("togglelogic events: could not restore deduplication history");
      } finally { lines.close(); input.destroy(); }
    }
  }

  function emit(event, input = {}) {
    if (!TYPES.has(event)) return Promise.resolve();
    if (event === "fallback_unresolved") {
      const row = { schema: "togglelogic.event.v1", ts: new Date(now()).toISOString(), event,
        ...eventEnvelope({ deploymentId, costCenter, ...input }), provider: identifier(input.provider),
        reason: ["routing_hook_error", "all_candidates_refused"].includes(input.reason) ? input.reason : "no_available_fallback",
        // 2.7.1-rc.2: every candidate's provider refused the account: name them and their until-times.
        ...(input.reason === "all_candidates_refused" && Array.isArray(input.refusedProviders) ? { refusedProviders: input.refusedProviders
          .filter((r) => identifier(r?.provider) && REFUSAL_REASONS.includes(r?.reason) && ISO(r?.until))
          .slice(0, 32).map((r) => ({ provider: identifier(r.provider), reason: r.reason, refusalClass: refusalClassOf(r.reason), until: r.until })) } : {}) };
      queue = queue.then(() => log.write(row)).catch(() => { fallbackLogger?.warn?.("ToggleLogic fallback_unresolved event write failed"); });
      return queue;
    }
    if (event === "audit_write_failed") {
      // 2.1.5: the audit sink is failing. Written to this events file only —
      // never to the audit sink, which is the thing that is failing. Fixed
      // allowlist: counts, ISO timestamps and an error code; no paths, no
      // error text. Not deduplicated: the audit logger already rate-limits
      // reports, and every report carries cumulative counts.
      const row = { schema: "togglelogic.event.v1", ts: new Date(now()).toISOString(), event,
        ...eventEnvelope({ deploymentId, costCenter, requestIdReason: "audit-sink" }),
        failedCount: COUNT(input.failedCount), sinceLastReport: COUNT(input.sinceLastReport),
        firstFailureAt: ISO(input.firstFailureAt), lastFailureAt: ISO(input.lastFailureAt),
        errorCode: typeof input.errorCode === "string" && /^[A-Z0-9_]{1,32}$/.test(input.errorCode) ? input.errorCode : "EUNKNOWN" };
      queue = queue.then(() => log.write(row)).catch(() => { fallbackLogger?.error?.("ToggleLogic audit_write_failed event write failed; audit and events sinks are both failing"); });
      return queue;
    }
    if (event === "provider_balance_low") {
      if (!identifier(input.provider) || !identifier(input.period) || !Number.isFinite(input.estimatedRemainingUsd) ||
          !["usd", "pct"].includes(input.threshold?.kind) || !Number.isFinite(input.threshold?.value)) return Promise.resolve();
      const row = { schema: "togglelogic.event.v1", ts: new Date(now()).toISOString(), event, ...eventEnvelope({ deploymentId, costCenter, ...input }),
        provider: identifier(input.provider), period: identifier(input.period), basis: "estimate",
        estimatedRemainingUsd: input.estimatedRemainingUsd, threshold: { kind: input.threshold.kind, value: input.threshold.value } };
      queue = queue.then(async () => {
        await Promise.allSettled([log.write(row), Promise.resolve().then(() => audit?.emit?.({ event, outcome: "success", principal: { source: "cost-visibility" }, details: row }))]);
      }).catch(() => {});
      return queue;
    }
    if (event === "provider_unavailable" || event === "provider_available") {
      if (!identifier(input.provider)) return Promise.resolve();
      if (event === "provider_unavailable" && (!REFUSAL_REASONS.includes(input.reason) ||
          !Number.isFinite(input.since) || !Number.isFinite(input.cooldownUntil))) return Promise.resolve();
      // 2.7.1-rc.2: the refusal class (billing | auth) and the refused model ride
      // on provider_unavailable; provider_available names why it cleared early.
      const row = { schema: "togglelogic.event.v1", ts: new Date(now()).toISOString(), event, ...eventEnvelope({ deploymentId, costCenter, ...input }), provider: identifier(input.provider),
        ...(event === "provider_unavailable" ? { reason: input.reason, refusalClass: refusalClassOf(input.reason), ...(identifier(input.model) ? { model: identifier(input.model) } : {}),
          since: input.since, cooldownUntil: input.cooldownUntil } : {}),
        ...(event === "provider_available" && PROVIDER_AVAILABLE_REASONS.includes(input.reason) ? { reason: input.reason } : {}) };
      queue = queue.then(async () => {
        await Promise.allSettled([log.write(row), Promise.resolve().then(() => audit?.emit?.({ event, outcome: "success", principal: { source: "plugin" }, details: row }))]);
      }).catch(() => {});
      return queue;
    }
    const budget = event === EVENTS.BUDGET_THRESHOLD_CROSSED;
    if (budget && (!/^\d{4}-(0[1-9]|1[0-2])$/.test(input.month) ||
        ![input.thresholdPct, input.monthlyUsd, input.spentUsd].every(Number.isFinite))) return Promise.resolve();
    const row = {
      schema: "togglelogic.event.v1", ts: new Date(input.ts ?? now()).toISOString(), event,
      ...eventEnvelope({ deploymentId, costCenter, ...input }),
      ...(budget ? { month: input.month, thresholdPct: input.thresholdPct, monthlyUsd: input.monthlyUsd,
        spentUsd: input.spentUsd, unpricedCalls: input.unpricedCalls ?? 0,
        usageMissingCalls: input.usageMissingCalls ?? 0, historyIncomplete: input.historyIncomplete === true } : {
        provider: identifier(input.provider), model: identifier(input.model), resolvedRef: identifier(input.resolvedRef),
      ...(event === EVENTS.MODEL_UNPRICED ? { reason: input.reason === "outside-price-coverage" ? "outside-price-coverage" : "no-price-in-source" } : { calls: 1 }) }),
    };
    queue = queue.then(async () => {
      await load();
      const today = new Date(now()).toISOString().slice(0, 10);
      for (const [id, value] of seen) {
        if (!value.month && value.day < today) seen.delete(id);
      }
      if (seen.has(key(row))) return;
      remember(row);
      // Independent sinks: an audit failure must not prevent the host event.
      await Promise.allSettled([
        Promise.resolve().then(() => log.write(row)),
        Promise.resolve().then(() => audit?.emit({ event, outcome: OUTCOMES.FAILURE,
          principal: { source: "cost-visibility" }, correlationId: row.requestId ?? undefined,
          details: row })),
      ]);
    }).catch(() => { fallbackLogger?.warn?.("togglelogic events: event emission failed"); });
    return queue;
  }
  return { emit, flush: () => queue, path: log.path };
}
