/*
 * ToggleLogic (Free Tier) — host-neutral decision core: decide(request).
 * (c) 2026 Motherboard, Inc. Source-available under the ToggleLogic Free-Tier
 * License (see LICENSE); all rights reserved.
 * PATENT PENDING.
 */

/**
 * The routing decision order. Extracted from the OpenClaw interceptor in M1
 * step 3 (Free 2.2.0); reordered in M6 (Free 2.3.0) so owner pins sit BELOW the
 * owner's own protected pick and ABOVE a skill's request. Order (M6 §4.1):
 *
 *   1. governed escalation pre-check      5. early failover of the pending model
 *   2. protected user selection           6. mode dispatch (configured route)
 *   3. owner pins (task, else all-tasks)  7. governed escalation post-check
 *   4. request selection                  8. failover of the selected model
 *
 * Image guard (Free 2.6.0): on a turn with an image attachment ToggleLogic never
 * routes to a model whose metadata says it takes no image input (services
 * `modelInputs(ref)`; unknown is not text-only). An owner pin to such a model is
 * not applied (`text_only_model`), a work class skips the member, and any other
 * routed result becomes a loud passthrough (`image_guard_text_only`). The
 * owner's own `/model` pick and a request selection are not routed by
 * ToggleLogic and are left as they are.
 *
 * BEHAVIOR CHANGE vs 2.2.x (stated loudly in CHANGELOG/README at release): an
 * explicit `/model` pick (source "user") now beats an active all-tasks owner
 * override; in 2.2.x the override won. The override still beats a skill's
 * request selection and the configured route. Owner pins resolve through
 * routing/owner-pins.js; the most specific applicable pin wins (a task pin beats
 * the all-tasks pin, §4.4). The `pins` block (§4.2) rides on every response from
 * step 2 onward — applied, outranked, blocked, or absent.
 *
 * Input is a DecisionRequest built by a host adapter:
 *   requestId     correlation id (the routing record's id)
 *   agent         host agent or route id, passed to the lineage resolver
 *   defaultRef    the host's declared default for this agent or route
 *   requested     { ref, provider, model, source, pinSource? }, source one of
 *                 user | request | auto | default | none
 *   candidates    host allowlist (refs); fallbacks: host fallback refs, in order
 *   routeHint     OPTIONAL, Free 2.4.0: a generic externally-supplied binding
 *                 { providerOverride?, modelOverride? } applied at precedence 4
 *                 (integration_route_hint) only on a labeled turn when steps 2/3/6
 *                 produced no model. No integration-specific identifiers.
 *   credentialBinding OPTIONAL, Free 2.7.0-rc.2: { provider, basis, profileId? }
 *                 when the run's credentials are bound to one provider (see
 *                 routing/provider-guard.js); a work class or engine choice of
 *                 another provider is then not applied.
 *   host          { event, context } — TRANSITIONAL: still needed by governed
 *                 escalation and mode dispatch until those take request fields
 *                 (M1 steps 4 and 7). The core reads nothing else from it.
 *
 * `requested`, `candidates` and `fallbacks` may be lazy getters: the core reads
 * them at exactly the point the interceptor did, so host reads (session store,
 * host config) happen in the same order and only when they did before.
 *
 * Output is a DecisionResponse:
 *   decision      { action: "route" | "passthrough", ref?, provider?, model? }
 *   reason        selectionReason vocabulary
 *   rationale     { details }
 *   policyDigest  "sha256:<hex>" of the canonical JSON of the policy in force
 *   costEstimate  { priced, usd, basis, unpricedReason? } — dollars only; only
 *                 computed when the request carries usageEstimate and a pricing
 *                 service is injected; never a $0 stand-in for unknown
 *   engine        { product, version }
 * The response conforms to docs/design/schemas/decision-response.v1.schema.json.
 *
 * The adapter supplies hooks: `decision` (the routing record to fill),
 * `record()` (finalize and write it) and `beforeDispatch()` (host dedupe; false
 * stops before mode dispatch with a passthrough and no record).
 *
 * No environment reads, no default home paths, no host imports.
 */
import { deriveLineage } from "../routing/lineage.js";
import { resolveEffectiveMode, dispatchByMode, configuredTaskLabel } from "../routing/modes.js";
import { resolveOwnerPins } from "../routing/owner-pins.js";
import { PIN_RELEASED_PRIOR } from "../routing/pin-lifetime.js";
import { hasImageAttachment } from "../routing/decision.js";
import { isTextOnly } from "../routing/model-inputs.js";
import { guardEngineChoice, GUARDED_REASONS, PROVIDER_GUARD_SKIP_REASONS } from "../routing/provider-guard.js";
import { EVENTS, OUTCOMES } from "../audit/audit-events.js";
import crypto from "node:crypto";

export const DECISION_API_VERSION = "togglelogic.decision/v1";
// Typed reason on a routing record whose owner pin was not applied to a scheduled run.
export const OWNER_PIN_SKIPPED_SCHEDULED_RUN = "owner_pin_skipped_scheduled_run";
// Typed reason on a routing record for a host fallback attempt of a run whose
// first attempt took an owner pin: the pin yields and the host's candidate runs.
export const OWNER_PIN_YIELDED_FALLBACK = "owner_pin_yielded_fallback";
// Free 2.6.0 image guard: a pin or member not applied because the turn has an
// image and the model takes text only; and the loud passthrough reason when a
// routed result would have sent an image turn to such a model.
export const TEXT_ONLY_MODEL = "text_only_model";
export const IMAGE_GUARD_TEXT_ONLY = "image_guard_text_only";
// Free 2.7.1-rc.2 provider refusals: the decision-log field listing every model
// skipped because its provider refused the account, and the loud reason when no
// candidate is left.
export const SKIPPED_REFUSED_PROVIDER = "skipped_refused_provider";
export const ALL_CANDIDATES_REFUSED = "all_candidates_refused";
const isoOf = (ms) => { try { return new Date(ms).toISOString(); } catch { return null; } };
const providerOf = (ref) => typeof ref === "string" && ref.includes("/") ? ref.slice(0, ref.indexOf("/")) : null;
// How long a run that took a pin is remembered, and how many such runs at most.
const PINNED_RUN_TTL_MS = 6 * 3_600_000;
const PINNED_RUN_MAX = 1024;
const cleanId = (value) => typeof value === "string" && value.trim() ? value.trim() : null;

// The interceptor's own "no change" marker. The audit outcome is "noop" for any
// decision that leaves the model unchanged — this marker or an empty override
// from mode dispatch (Free 2.1.x reported the latter as "success").
const NO_CHANGE = Object.freeze({});
const emit = (audit, event, value) => { try { audit?.emit?.({ event, ...value }); } catch {} };

export function overrideToDecision(override) {
  const provider = override?.providerOverride || null;
  const model = override?.modelOverride || null;
  if (!provider && !model) return { action: "passthrough" };
  return { action: "route", ref: provider && model ? `${provider}/${model}` : (model || provider),
    ...(provider ? { provider } : {}), ...(model ? { model } : {}) };
}

// Canonical JSON (sorted keys, no whitespace) so the digest names the policy, not
// its key order. Functions/undefined are dropped as JSON.stringify would.
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined || typeof v === "function" ? "null" : canonicalJson(v))).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().filter((k) => value[k] !== undefined && typeof value[k] !== "function")
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function policyDigestOf(policy) {
  return `sha256:${crypto.createHash("sha256").update(canonicalJson(policy ?? {})).digest("hex")}`;
}

function unpriced(reason) { return { priced: false, usd: null, basis: "none", unpricedReason: reason }; }


export function createDecisionCore({ policy, services = {}, product = "togglelogic-free", version = null } = {}) {
  const { audit = null, seam, availability = null, lineageResolver = null, usageEvents = null,
    fallbackLogger = null, governedEscalation = null, paths = null, familyResolver = null, pinLifetime = null, modelInputs = null } = services;
  const config = policy;
  const policyDigest = policyDigestOf(policy);
  const pricing = services.pricing ?? null;
  // 2.5.0-rc.2: runs whose model attempt took an owner pin, by host run id:
  // { requestedRef, pinnedRef, at }. requestedRef is the model the host asked
  // about for that attempt. The host asks again with the SAME run id and a
  // DIFFERENT model only for a fallback candidate after a failed attempt; the
  // pin then yields so the host's candidate runs.
  const pinnedRuns = new Map();
  function notePinnedRun(runId, requestedRef, pinnedRef) {
    if (!runId || pinnedRuns.has(runId)) return;
    const now = Date.now();
    for (const [key, entry] of pinnedRuns) if (now - entry.at >= PINNED_RUN_TTL_MS) pinnedRuns.delete(key);
    pinnedRuns.set(runId, { requestedRef: requestedRef ?? null, pinnedRef, at: now });
    while (pinnedRuns.size > PINNED_RUN_MAX) pinnedRuns.delete(pinnedRuns.keys().next().value);
  }

  function unresolved(decision, reason) {
    const details = { reason, selectionReason: "fallback_unresolved", selectedModel: decision.selectedModel };
    emit(audit, EVENTS.ROUTING_DECISION, { outcome: OUTCOMES.FAILURE, principal: { source: "plugin" }, details, correlationId: decision.requestId });
    try { void Promise.resolve(usageEvents?.emit("fallback_unresolved", { provider: decision.selectedProvider, reason, requestId: decision.requestId })).catch(() => {}); } catch {}
    try { fallbackLogger?.warn?.("ToggleLogic fallback_unresolved: no fallback resolved; preserving the selection"); } catch {}
  }

  // 2.7.1-rc.2: every candidate's provider refused the account (billing or
  // auth). Loud: a FAILURE audit, an error-level operator log naming each refused
  // provider and its until-time, and a fallback_unresolved event. Never a silent
  // route to some other (unpriced or not allowed) model.
  function allRefused(decision, refusedProviders) {
    const names = refusedProviders.map((r) => `${r.provider} (${r.reason}, until ${r.until})`).join(", ");
    emit(audit, EVENTS.ROUTING_DECISION, { outcome: OUTCOMES.FAILURE, principal: { source: "plugin" },
      details: { selectionReason: ALL_CANDIDATES_REFUSED, selectedModel: decision.selectedModel, refusedProviders }, correlationId: decision.requestId });
    try { void Promise.resolve(usageEvents?.emit("fallback_unresolved", { provider: decision.selectedProvider, reason: ALL_CANDIDATES_REFUSED, refusedProviders, requestId: decision.requestId })).catch(() => {}); } catch {}
    try { fallbackLogger?.error?.(`ToggleLogic ${ALL_CANDIDATES_REFUSED}: every candidate model's provider refused this account: ${names}. ` +
      "No other model is chosen. Fix the account or clear the provider (togglelogic-cost providers --clear <provider>)."); } catch {}
  }

  // Dollar estimate for the model that will actually run (the routed ref, else the
  // host's requested/default model). Only with a caller usageEstimate.
  async function estimate(request, decisionOut) {
    const usage = request?.usageEstimate;
    if (!usage || (usage.inputTokens === undefined && usage.outputTokens === undefined)) return unpriced("no_usage_estimate");
    const tokens = (n) => n === undefined || (Number.isInteger(n) && n >= 0);
    if (!tokens(usage.inputTokens) || !tokens(usage.outputTokens)) return unpriced("invalid_usage_estimate");
    if (!pricing?.resolve || !pricing?.costUsd) return unpriced("no_pricing_service");
    const ref = decisionOut.action === "route" ? decisionOut.ref : (request.requested?.ref || request.defaultRef);
    if (!ref || !ref.includes("/")) return unpriced("no_model_ref");
    let info;
    try { info = await pricing.resolve(ref); } catch { return unpriced("pricing_error"); }
    if (!info?.curated) return unpriced("outside_price_catalog");
    if (!info.priced) return unpriced("no_published_price");
    let usd;
    try { usd = pricing.costUsd(info, { input: usage.inputTokens ?? 0, output: usage.outputTokens ?? 0 }); } catch { return unpriced("pricing_error"); }
    return Number.isFinite(usd) && usd >= 0 ? { priced: true, usd, basis: "usage_estimate" } : unpriced("no_published_price");
  }

  // The host fallback chain with refused providers removed, per decision; set
  // only when something was removed (otherwise the host's chain is untouched).
  const chainOverrides = new WeakMap();

  async function respond(request, decision, override, pins = null) {
    const decisionOut = overrideToDecision(override);
    const chain = decision ? chainOverrides.get(decision) : undefined;
    if (chain) decisionOut.fallbacks = [...chain];
    return {
      apiVersion: DECISION_API_VERSION,
      correlationId: String(decision?.requestId ?? request?.requestId ?? ""),
      decision: decisionOut,
      reason: decision?.selectionReason ?? "passthrough",
      rationale: { details: decision?.selectionDetails ?? {} },
      policyDigest,
      costEstimate: await estimate(request, decisionOut),
      engine: { product, version: String(version ?? "unknown") },
      ...(pins ? { pins } : {}),
    };
  }

  async function decide(request, { decision, record = () => {}, beforeDispatch = () => true } = {}) {
    const event = request?.host?.event;
    const context = request?.host?.context;
    // Image guard: the ref's known input modalities exclude images on an image turn.
    const imageTurn = hasImageAttachment(event);
    const textOnlyRef = (ref) => {
      if (!imageTurn || typeof modelInputs !== "function" || typeof ref !== "string" || !ref) return false;
      try { return isTextOnly(modelInputs(ref)); } catch { return false; }
    };

    // 1. Governed escalation pre-check.
    const governedPrior = governedEscalation?.beforeRouting(event?.prompt, context);
    if (governedPrior?.shortCircuit) return respond(request, decision, governedPrior.override || NO_CHANGE);

    // 2.7.1-rc.2: providers that refused the account (billing / auth) and are
    // still inside their cooldown. Each model skipped for that reason is named
    // in the decision log (skipped_refused_provider: ref, provider, reason, until,
    // stage). The host's fallback chain is returned without them.
    const refusedNow = typeof availability?.refused === "function" ? availability.refused() : [];
    const refusalOf = (provider) => refusedNow.find((r) => r.provider === provider) ?? null;
    // The refused providers among `refs` (all refused providers when not given).
    const refusedList = (refs = null) => {
      const wanted = refs ? new Set(refs.map(providerOf).filter(Boolean)) : null;
      return refusedNow.filter((r) => !wanted || wanted.has(r.provider))
        .map((r) => ({ provider: r.provider, reason: r.reason, refusalClass: r.refusalClass, until: isoOf(r.cooldownUntil) }));
    };
    const skipRefused = (ref, stage, source = null) => {
      const r = refusalOf(providerOf(ref));
      if (!r) return;
      const list = decision[SKIPPED_REFUSED_PROVIDER] ||= [];
      if (list.some((s) => s.ref === ref && s.stage === stage)) return;
      list.push({ ref, provider: r.provider, reason: r.reason, refusalClass: r.refusalClass, until: isoOf(r.cooldownUntil), stage, ...(source ? { source } : {}) });
    };
    if (refusedNow.length) {
      const chain = request.fallbacks ?? [];
      const kept = chain.filter((ref) => !refusalOf(providerOf(ref)));
      if (kept.length !== chain.length) {
        for (const ref of chain) if (!kept.includes(ref)) skipRefused(ref, "host_fallback_chain");
        chainOverrides.set(decision, kept);
        decision.fallbacksReturned = [...kept];
      }
    }

    // Owner pins (M6 §4.1). Resolved here — after the governed pre-check, before
    // the pin tier (step 3) — so the `pins` block (§4.2) can ride on every
    // response from step 2 onward, including the user-selection return where a
    // pin is reported `outranked_by_user`. Reads the host task label only (not
    // any lazy request field), so it does not perturb the host read order.
    const pinLabel = configuredTaskLabel(event, context);
    // M6 §5.1: a family pin resolves to its newest configured+allowed member via
    // the injected resolver (T4). Synchronous — no catalog fetch on the hot path.
    const resolveFamily = familyResolver
      ? (family) => { const r = familyResolver(family, request.agent); return { resolved_ref: r?.child ?? null, resolution_reason: r?.reason }; }
      : null;
    const pins = resolveOwnerPins(config.ownerOverride, { label: pinLabel, paths, resolveFamily });
    // Account for a set/clear in the audit stream exactly once per file version
    // (§4.3): the CLI never writes audit, so the hook emits OWNER_PIN_CHANGE on
    // the first decision that observes a new version, carrying scopes + metadata
    // only (never a model recommendation, never a price).
    if (pins.changed && pins.changed.length) emit(audit, EVENTS.OWNER_PIN_CHANGE, { outcome: OUTCOMES.NOOP, principal: { source: "owner" }, details: { scopes: pins.changed }, correlationId: decision.requestId });
    // Malformed scope → fail-closed; surface it loudly exactly once per file
    // version, in the audit stream and the operator log. (The pins block below
    // still reports the scope as `malformed`.)
    if (pins.rejections.length) {
      emit(audit, EVENTS.OWNER_PIN_REJECTED, { outcome: OUTCOMES.FAILURE, principal: { source: "owner" }, details: { rejected: pins.rejections }, correlationId: decision.requestId });
      try { fallbackLogger?.warn?.(`ToggleLogic owner-pin rejected (fail-closed): ${pins.rejections.map((r) => `${r.scope} ${r.reason}`).join("; ")}`); } catch {}
    }
    // 2.4.1-rc.2: owner pins never apply to a scheduled run (host trigger
    // "cron"). A scheduled job may fix its own inference account, which the hook
    // context does not show, so a pin to another provider could fail the run. The
    // turn routes as if no pin existed; each skipped pin is named in the record.
    const scheduledRun = typeof context?.trigger === "string" && context.trigger.trim() === "cron";
    const skipped = scheduledRun ? [pins.task, pins.all].filter((s) => s?.eligible === true) : [];
    if (skipped.length) {
      decision.ownerPinSkipped = { reason: OWNER_PIN_SKIPPED_SCHEDULED_RUN, trigger: "cron",
        pins: skipped.map((s) => ({ scope: s.scope, pinned_ref: s.resolvedRef })) };
    }
    // 2.5.0: pin lifetime (docs/design/OWNER-PIN-TASK-LIFETIME.md). A "task"
    // pin covers one owner run; once that task completed, failed or the pin
    // lapsed, it is released and this turn routes as if no pin existed, with a
    // typed note on the record. Sticky pins are untouched (gate returns null).
    // Scheduled runs never reach the gate, so they never take or consume a pin.
    const lifeGate = { task: null, all: null };
    if (pinLifetime && !scheduledRun) {
      for (const which of ["task", "all"]) if (pins[which]?.eligible === true) lifeGate[which] = pinLifetime.gate(pins[which], { context });
    }
    const lifeBlocked = (which) => lifeGate[which]?.apply === false;
    const imageBlocked = (which) => pins[which]?.eligible === true && textOnlyRef(pins[which].resolvedRef);
    const released = ["task", "all"].map((which) => lifeGate[which]?.released).filter(Boolean);
    if (released.length) decision.pinReleasedPrior = { note: PIN_RELEASED_PRIOR, pins: released };
    const taskEligible = !scheduledRun && pins.task?.eligible === true && !lifeBlocked("task") && !imageBlocked("task");
    const allEligible = !scheduledRun && pins.all?.eligible === true && !lifeBlocked("all") && !imageBlocked("all");

    // The `pins` block for the response (§4.2), one block per scope. pinsBlock()
    // decides each scope's status/reason: `won` is the scope that took the pin
    // tier ("task" | "all" | null); `failedOver` is that same scope when its
    // resolved provider was unavailable, so the pin is reported
    // not_applied/unavailable (§5.3) while the turn routes to the failover
    // target. `outrankedBy` is "user" when the owner's own pick beat the tier.
    // Intrinsic block reasons (expired/inactive/unavailable/malformed) always win
    // over an outranking reason.
    const pinScopeBlock = (scope, status, reason) => {
      if (!scope) return null;
      const base = {
        scope: scope.scope,
        pin_target: scope.pinTarget,
        ...(scope.modelRef !== undefined ? { model_ref: scope.modelRef } : {}),
        ...(scope.family !== undefined ? { family: scope.family } : {}),
        resolved_ref: scope.resolvedRef,
        ...(scope.resolutionReason !== undefined ? { resolution_reason: scope.resolutionReason } : {}),
        ...(scope.setBy !== undefined ? { set_by: scope.setBy } : {}),
        ...(scope.setAtMs !== undefined ? { set_at_ms: scope.setAtMs } : {}),
        expires_at_ms: scope.expiresAtMs,
        ...(scope.noExpiry ? { no_expiry: true } : {}),
      };
      return status === "applied"
        ? { ...base, status: "applied", reason: "applied" }
        : { ...base, status: "not_applied", reason };
    };
    const pinsBlock = (won, { outrankedBy = null, failedOver = null, yielded = null } = {}) => {
      const blockFor = (scope, which, outrankReason) =>
        !scope ? null
          : failedOver === which ? pinScopeBlock(scope, "not_applied", "unavailable")
          : yielded === which ? pinScopeBlock(scope, "not_applied", OWNER_PIN_YIELDED_FALLBACK)
          : won === which ? pinScopeBlock(scope, "applied")
          : pinScopeBlock(scope, "not_applied", scope.blockReason ?? (lifeBlocked(which) ? lifeGate[which].reason : null) ?? outrankReason ?? (skipped.includes(scope) ? OWNER_PIN_SKIPPED_SCHEDULED_RUN : null) ?? (imageBlocked(which) ? TEXT_ONLY_MODEL : null));
      return {
        labelSeen: pins.labelSeen,
        task: blockFor(pins.task, "task", outrankedBy === "user" ? "outranked_by_user" : null),
        all: blockFor(pins.all, "all",
          outrankedBy === "user" ? "outranked_by_user" : (won ?? yielded) === "task" ? "outranked_by_task_pin" : null),
      };
    };
    // §4.5: log the full pins snapshot in EVERY routing record. `snapshot` stamps
    // decision.pins (for the log) and returns the same block handed to respond(),
    // so the record and the response carry one identical view. Call it BEFORE
    // record() (and before applyPin, which records internally).
    const snapshot = (won, opts = {}) => (decision.pins = pinsBlock(won, opts));

    async function failover(ref, unchanged = NO_CHANGE) {
      if (!ref || !availability?.unavailable(ref.split("/")[0])) return null;
      skipRefused(ref, "selected", decision.selectionReason ?? null);
      let resolution;
      try { resolution = await lineageResolver?.(request.agent); } catch { /* try configured host fallbacks */ }
      if (!resolution?.child) {
        const allowed = new Set(request.candidates);
        const child = request.fallbacks.find((candidate) => allowed.has(candidate) && !availability.unavailable(candidate.split("/")[0]));
        if (child) resolution = { child, lineage: deriveLineage(child).lineage, reason: "host-configured-fallback" };
      }
      if (!resolution?.child && refusedNow.length && [ref, ...request.fallbacks].every((candidate) => availability.unavailable(candidate.split("/")[0]))) {
        decision.selectedModel = ref; decision.selectedProvider = ref.split("/")[0];
        decision.selectionReason = ALL_CANDIDATES_REFUSED;
        decision.selectionDetails = { failure: ALL_CANDIDATES_REFUSED, refusedProviders: refusedList([ref, ...request.fallbacks]) };
        allRefused(decision, decision.selectionDetails.refusedProviders);
        return unchanged;
      }
      if (!resolution?.child) {
        decision.selectedModel = ref; decision.selectedProvider = ref.split("/")[0];
        decision.selectionReason = "fallback_unresolved";
        decision.selectionDetails = { failure: "no_available_fallback", skipped: resolution?.skipped ?? [] };
        unresolved(decision, "no_available_fallback");
        return unchanged;
      }
      const next = resolution.child, split = next.indexOf("/");
      decision.selectedModel = next; decision.selectedProvider = next.slice(0, split);
      decision.selectionReason = "provider_unavailable";
      decision.selectionDetails = { unavailableProvider: ref.split("/")[0], lineage: resolution.lineage,
        resolvedChild: next, resolutionReason: resolution.reason, skipped: resolution.skipped ?? [] };
      emit(audit, EVENTS.ROUTING_DECISION, { outcome: OUTCOMES.SUCCESS, principal: { source: "plugin" },
        details: { selectionReason: decision.selectionReason, ...decision.selectionDetails }, correlationId: decision.requestId });
      return { providerOverride: next.slice(0, split), modelOverride: next.slice(split + 1) };
    }

    // 2. Protected user selection — the owner's own `/model` pick. Wins over
    //    every pin (M6 §4.1, R1); active pins are reported `outranked_by_user`.
    const requested = request.requested;
    if (requested?.source === "user") {
      decision.selectedModel = requested.ref; decision.selectedProvider = requested.provider; decision.selectionReason = "user_selection"; decision.selectionDetails = { matched_rule: "user_selection_precedence", pin_source: requested.pinSource };
      if (availability?.unavailable(requested.provider)) {
        // 2.7.1-rc.2: the owner's pick is on a provider that refused the account;
        // the call cannot succeed. Fail over loudly, naming the pick.
        const kept = { ...decision.selectionDetails };
        const fo = await failover(requested.ref);
        decision.selectionDetails = { ...decision.selectionDetails, ...kept, userSelectionConflict: true, refusedSelection: { source: "user", ref: requested.ref } };
        const block = snapshot(null, { outrankedBy: "user" });
        record();
        return respond(request, decision, fo || NO_CHANGE, block);
      }
      const block = snapshot(null, { outrankedBy: "user" });
      record();
      emit(audit, EVENTS.ROUTING_DECISION, { outcome: OUTCOMES.NOOP, principal: { source: "user" }, details: { selectedModel: requested.ref, ...decision.selectionDetails }, correlationId: decision.requestId });
      return respond(request, decision, NO_CHANGE, block);
    }

    // 3. Owner pins — the most specific applicable pin wins (task beats all,
    //    §4.4). A task pin keeps 2.2.x's richer details; the all-tasks pin keeps
    //    emitting `owner_override` unchanged (§3.4, Q3) so no existing decision
    //    consumer breaks — scope/target ride in the `pins` block, not the reason.
    //    §5.3: if the winning pin's resolved provider is unavailable, run the
    //    SAME failover path a configured route uses — never serve the pin's ref
    //    to a dead provider. On failover the pin is reported not_applied/
    //    unavailable with the failover target in selectionDetails; with no
    //    available target the decision is fallback_unresolved (loud), as today.
    const applyPin = (scope, reason, details) => {
      const ref = scope.resolvedRef, slash = ref.indexOf("/");
      const providerOverride = ref.slice(0, slash), modelOverride = ref.slice(slash + 1);
      decision.selectedModel = ref; decision.selectedProvider = providerOverride;
      decision.selectionReason = reason; decision.selectionDetails = { ...details };
      record();
      emit(audit, EVENTS.ROUTING_DECISION, { outcome: OUTCOMES.SUCCESS, principal: { source: "owner" }, subject: { hook: "before_model_resolve" }, details: { mode: reason, selectedModel: ref, ...decision.selectionDetails }, correlationId: decision.requestId });
      return { modelOverride, providerOverride };
    };
    // Apply the winning pin, failing over loudly if its provider is down (§5.3).
    const applyPinTier = async (which, scope, reason, details) => {
      const ref = scope.resolvedRef;
      // A task-lifetime pin not yet taken: this run is now its covered run.
      if (lifeGate[which]?.bindable) pinLifetime.bind(scope, { context });
      if (availability?.unavailable(ref.slice(0, ref.indexOf("/")))) {
        // failover() sets the decision fields and emits its own provider_unavailable
        // / fallback_unresolved audit. Annotate the record with the pin that could
        // not be served so selectionDetails shows the pin + the unavailability +
        // the failover target; the `pins` block reports it not_applied/unavailable.
        const fo = await failover(ref);
        decision.selectionDetails = { ...decision.selectionDetails,
          pinned_scope: scope.scope, pin_target: scope.pinTarget, pinned_ref: ref,
          ...(scope.family !== undefined ? { pinned_family: scope.family } : {}) };
        const block = snapshot(which, { failedOver: which });
        record();
        return respond(request, decision, fo || NO_CHANGE, block);
      }
      const block = snapshot(which);
      const override = applyPin(scope, reason, details);
      if (!request.preflight) notePinnedRun(cleanId(context?.runId), request.requested?.ref, ref);
      return respond(request, decision, override, block);
    };
    // 2.5.0-rc.2: a host fallback attempt of a run whose earlier attempt took
    // the pin (same run id, a different requested model; never a preflight).
    // The pin is not applied again: the turn passes through so the host's own
    // fallback candidate runs, and the record names the pinned ref that failed.
    const yieldToFallback = (which) => {
      const prior = request.preflight ? null : pinnedRuns.get(cleanId(context?.runId));
      const candidate = requested?.ref ?? null;
      if (!prior || !candidate || candidate === prior.requestedRef) return null;
      const scope = pins[which];
      decision.selectedModel = candidate; decision.selectedProvider = requested.provider ?? null;
      decision.selectionReason = OWNER_PIN_YIELDED_FALLBACK;
      decision.selectionDetails = { matched_rule: OWNER_PIN_YIELDED_FALLBACK, scope: scope.scope, failed_pinned_ref: prior.pinnedRef, host_candidate: candidate };
      decision.ownerPinYielded = { reason: OWNER_PIN_YIELDED_FALLBACK, scope: scope.scope, failed_pinned_ref: prior.pinnedRef, host_candidate: candidate };
      const block = snapshot(null, { yielded: which });
      record();
      emit(audit, EVENTS.ROUTING_DECISION, { outcome: OUTCOMES.NOOP, principal: { source: "plugin" }, subject: { hook: "before_model_resolve" }, details: { mode: OWNER_PIN_YIELDED_FALLBACK, selectedModel: candidate, ...decision.selectionDetails }, correlationId: decision.requestId });
      return respond(request, decision, NO_CHANGE, block);
    };
    const pinTier = taskEligible ? "task" : allEligible ? "all" : null;
    const yielded = pinTier ? yieldToFallback(pinTier) : null;
    if (yielded) return yielded;
    if (taskEligible) {
      const s = pins.task;
      const details = s.pinTarget === "family"
        ? { matched_rule: "task_pin", scope: s.scope, pin_target: "family", family: s.family, resolved_ref: s.resolvedRef, resolution_reason: s.resolutionReason }
        : { matched_rule: "task_pin", scope: s.scope, pin_target: "model", resolved_ref: s.resolvedRef };
      return applyPinTier("task", s, "task_pin", details);
    }
    if (allEligible) {
      // The all-tasks pin keeps 2.2.x's `owner_override` reason + minimal details
      // in the record/audit (scope/target are in the `pins` block).
      return applyPinTier("all", pins.all, "owner_override", { matched_rule: "owner_override" });
    }

    // 4. Request selection — a skill's requested model. Below the pin tier, so an
    //    applicable pin already won above; a blocked pin shows its block reason.
    if (requested?.source === "request") {
      decision.selectedModel = requested.ref; decision.selectedProvider = requested.provider; decision.selectionReason = "request_selection";
      decision.selectionDetails = { matched_rule: "request_selection_precedence", host_default: request.defaultRef };
      if (availability?.unavailable(requested.provider)) {
        // 2.7.1-rc.2: a requested model (a skill's request, or the host's own
        // fallback candidate) on a refused provider fails over like any other path.
        const kept = { ...decision.selectionDetails };
        const fo = await failover(requested.ref);
        decision.selectionDetails = { ...decision.selectionDetails, ...kept, userSelectionConflict: true, refusedSelection: { source: "request", ref: requested.ref } };
        const block = snapshot(null);
        record();
        return respond(request, decision, fo || NO_CHANGE, block);
      }
      const block = snapshot(null);
      record();
      emit(audit, EVENTS.ROUTING_DECISION, { outcome: OUTCOMES.NOOP, principal: { source: "user" }, subject: { hook: "before_model_resolve" }, details: { mode: "request_selection", selectedModel: requested.ref, ...decision.selectionDetails }, correlationId: decision.requestId });
      return respond(request, decision, NO_CHANGE, block);
    }

    // 5. Early failover if the pending model's provider is unavailable.
    const pending = requested?.ref || request.defaultRef;
    let earlyFallback = await failover(pending);
    if (earlyFallback) { earlyFallback = guardImage(earlyFallback); const block = snapshot(null); record(); warnImageGuard(); return respond(request, decision, earlyFallback, block); }

    if (!beforeDispatch()) return respond(request, decision, NO_CHANGE, pinsBlock(null));

    // 6. Mode dispatch, then 7. governed escalation post-check.
    let override = NO_CHANGE;
    try {
      const mode = resolveEffectiveMode(config.mode, seam.status(), config);
      decision.mode = mode;
      let result = await dispatchByMode({ mode, event, hookContext: context, config, seam, familyResolver, agent: request.agent, availability, excludeRef: imageTurn ? textOnlyRef : null,
        refusedProviders: refusedNow.length ? refusedList() : null });
      // Free 2.7.0-rc.2: a work class or engine choice never switches the run to a
      // provider its credentials cannot use, nor overrides a model chosen for it
      // (routing/provider-guard.js). The requested model is kept and named.
      const guarded = GUARDED_REASONS[result?.selectionReason]
        ? guardEngineChoice({ result, requested: request.requested, defaultRef: request.defaultRef, binding: request.credentialBinding ?? (scheduledRun ? { provider: null, basis: "scheduled_run" } : null) }) : null;
      if (guarded) result = guarded;
      override = result.override; decision.selectedModel = result.selectedModel; decision.selectedProvider = result.selectedProvider; decision.selectionReason = result.selectionReason; decision.selectionDetails = result.selectionDetails;
      const governed = governedEscalation ? await governedEscalation.afterRouting(event?.prompt, context, result) : null;
      if (governed?.override) override = governed.override;
    } catch (error) {
      decision.selectionReason = "fallback"; decision.selectionDetails = { error: String(error?.message || error), fallbackOnError: config.intelligence.fallbackOnError };
      if (!config.intelligence.fallbackOnError) throw error;
    }

    // Precedence 4 (Free 2.4.0): integration route hint. Applies ONLY when
    // mode dispatch declined with a plain passthrough AND the turn carries a host
    // task label — the fallback tier for an externally-supplied binding, below
    // owner `/model` (step 2), owner pins (step 3) and configured routes/work
    // classes (step 6), above box default. It is NOT applied over an explicit
    // `work_class_floor_unmet`: a capability-gated turn that no eligible family can
    // serve must stay loud, never be re-routed to the hint's (non-capable) family.
    // A present-but-unusable hint FAILS LOUD (`integration_route_hint_unusable`),
    // never a silent drop to box default.
    if (overrideToDecision(override).action === "passthrough" && pinLabel && decision.selectionReason !== "work_class_floor_unmet"
      && !PROVIDER_GUARD_SKIP_REASONS.includes(decision.selectionReason)) {
      const hintRaw = request.routeHint;
      if (hintRaw) {
        const hint = overrideToDecision(hintRaw);
        if (hint.action === "route") {
          override = { ...(hint.provider ? { providerOverride: hint.provider } : {}), ...(hint.model ? { modelOverride: hint.model } : {}) };
          decision.selectedModel = hint.ref;
          decision.selectedProvider = hint.provider ?? (hint.ref.includes("/") ? hint.ref.slice(0, hint.ref.indexOf("/")) : null);
          decision.selectionReason = "integration_route_hint";
          decision.selectionDetails = { matched_rule: "integration_route_hint", label: pinLabel, resolvedRef: hint.ref };
        } else {
          decision.selectionReason = "integration_route_hint_unusable";
          decision.selectionDetails = { matched_rule: "integration_route_hint", label: pinLabel, failure: "unusable_route_hint" };
        }
      }
    }

    // 8. Failover of the selected model.
    const selectedRef = decision.selectedModel?.includes("/") ? decision.selectedModel
      : refOf(decision.selectedProvider, decision.selectedModel);
    override = await failover(selectedRef, override) || override;
    override = guardImage(override);
    const block = snapshot(null);
    record();
    // A declined floor, an unusable hint or the image guard is a LOUD failure,
    // surfaced as its own FAILURE audit + operator log (not the usual noop
    // passthrough signal).
    if (decision.selectionReason === IMAGE_GUARD_TEXT_ONLY) warnImageGuard();
    else if (decision.selectionReason === "work_class_floor_unmet" || decision.selectionReason === "integration_route_hint_unusable") {
      emit(audit, EVENTS.ROUTING_DECISION, { outcome: OUTCOMES.FAILURE, principal: { source: "plugin" }, subject: { hook: "before_model_resolve" }, details: { mode: decision.mode, selectionReason: decision.selectionReason, ...decision.selectionDetails }, correlationId: decision.requestId });
      try { fallbackLogger?.warn?.(`ToggleLogic ${decision.selectionReason}: ${decision.selectionDetails?.workClass ?? decision.selectionDetails?.label ?? ""} not routed (box default)`); } catch {}
    } else if (decision.selectionReason !== "fallback_unresolved" && decision.selectionReason !== ALL_CANDIDATES_REFUSED) {
      if (PROVIDER_GUARD_SKIP_REASONS.includes(decision.selectionReason)) {
        try { fallbackLogger?.info?.(`ToggleLogic ${decision.selectionReason}: kept ${decision.selectedModel ?? "the host model"}; ${decision.selectionDetails?.skipped?.candidate ?? ""} not applied`); } catch {}
      }
      emit(audit, EVENTS.ROUTING_DECISION, { outcome: overrideToDecision(override).action === "passthrough" ? OUTCOMES.NOOP : OUTCOMES.SUCCESS, principal: { source: "agent" }, subject: { hook: "before_model_resolve" }, details: { mode: decision.mode, selectedModel: decision.selectedModel, selectionReason: decision.selectionReason }, correlationId: decision.requestId });
    }
    return respond(request, decision, override, block);

    // Image guard on a routed result: an image turn routed to a text-only model
    // becomes a loud passthrough; the record names the model it would have used.
    function guardImage(candidate) {
      const out = overrideToDecision(candidate);
      if (out.action !== "route" || !textOnlyRef(out.ref)) return candidate;
      decision.selectionDetails = { matched_rule: IMAGE_GUARD_TEXT_ONLY, blockedRef: out.ref, blockedReason: decision.selectionReason,
        inputModalities: (() => { try { return modelInputs(out.ref); } catch { return null; } })() };
      decision.selectionReason = IMAGE_GUARD_TEXT_ONLY;
      decision.selectedModel = null; decision.selectedProvider = null;
      return NO_CHANGE;
    }
    function warnImageGuard() {
      if (decision.selectionReason !== IMAGE_GUARD_TEXT_ONLY) return;
      emit(audit, EVENTS.ROUTING_DECISION, { outcome: OUTCOMES.FAILURE, principal: { source: "plugin" }, subject: { hook: "before_model_resolve" }, details: { mode: decision.mode, selectionReason: decision.selectionReason, ...decision.selectionDetails }, correlationId: decision.requestId });
      try { fallbackLogger?.warn?.(`ToggleLogic ${IMAGE_GUARD_TEXT_ONLY}: ${decision.selectionDetails.blockedRef} takes no image input; image turn not routed (box default)`); } catch {}
    }
  }

  return Object.freeze({ decide, unresolved, notePinnedRun });
}

// provider + model → "provider/model"; model alone or provider alone as given.
function refOf(provider, model) {
  const clean = (value) => typeof value === "string" && value.trim() ? value.trim() : null;
  const p = clean(provider); const m = clean(model);
  if (!m) return p;
  if (!p) return m;
  return `${p}/${m}`;
}
