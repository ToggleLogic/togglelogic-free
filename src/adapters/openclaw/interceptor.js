/*
 * ToggleLogic (Free Tier) — before_model_resolve routing interceptor.
 * (c) 2026 Motherboard, Inc. Source-available under the ToggleLogic Free-Tier
 * License (see LICENSE); all rights reserved.
 * PATENT PENDING.
 */
import { hostFallbacks } from "../../usage/provider-refusal.js";
import { configuredModels, resolveLineage } from "../../routing/lineage-resolver.js";
import crypto from "node:crypto";
import { newDecision, finalizeDecision } from "../../routing/decision.js";
import { createDecisionCore } from "../../core/decide.js";
import { createModelInputs } from "../../routing/model-inputs.js";
import { runCredentialBinding, GUARDED_REASONS } from "../../routing/provider-guard.js";
import { hasSessionAutoModelFallbackProvenance, isProtectedUserSessionSelection, readHostSessionEntry, readSessionSelection } from "./session-store.js";
import { EVENTS, OUTCOMES } from "../../audit/audit-events.js";
import { outcomeLine } from "../../routing/outcomes.js";

const PASSTHROUGH = Object.freeze({});
const clean = (value) => typeof value === "string" && value.trim() ? value.trim() : null;
const emit = (audit, event, value) => { try { audit?.emit?.({ event, ...value }); } catch {} };

function selection(provider, model) {
  const p = clean(provider); const m = clean(model);
  if (!m) return p ? { provider: p, model: null, ref: p } : null;
  if (!p && m.includes("/")) return { provider: m.slice(0, m.indexOf("/")), model: m.slice(m.indexOf("/") + 1), ref: m };
  return { provider: p, model: m, ref: p ? `${p}/${m}` : m };
}

// Free 2.4.0: a generic externally-supplied route hint carried as
// SPAWN-TIME session metadata the host surfaces on every turn's event
// (event.metadata.routeHint). Read by generic field name only — no
// integration-specific identifiers. A present-but-empty hint is kept (not
// nulled) so the decision core can LOUD-FAIL on a present-but-unusable hint
// rather than silently drop to box default; absent metadata yields null.
function readRouteHint(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return { providerOverride: clean(raw.providerOverride), modelOverride: clean(raw.modelOverride) };
}


// 2.0.3: the model the host resolved for this request, compared against the
// host's configured default for the agent. A difference means the model was
// chosen for this request or session (a one-off --model, a /model selection now
// held in the host's SQLite session state, or a host fallback attempt). That
// choice is honored rather than silently replaced by a routing default.
function modelRef(value) {
  if (typeof value === "string") return clean(value);
  if (value && typeof value === "object") return clean(value.primary);
  return null;
}
export function hostDefaultModelRef(hostConfig, agentId) {
  const agents = hostConfig?.agents;
  const id = clean(agentId) || "main";
  const entry = Array.isArray(agents?.list) ? agents.list.find((a) => clean(a?.id) === id) : null;
  return modelRef(entry?.model) || modelRef(agents?.defaults?.model);
}
export function isRequestSelection(current, defaultRef) {
  if (!current?.model || !defaultRef) return false;
  const def = selection(null, defaultRef);
  if (!def?.model) return false;
  if (current.model.toLowerCase() !== def.model.toLowerCase()) return true;
  return Boolean(current.provider && def.provider && current.provider.toLowerCase() !== def.provider.toLowerCase());
}

// 2.1.4: the session's stored override was set by the host (auto model
// selection or a fallback), not by the user, and it is what the host resolved for
// this request. Such a model is not a user choice, so routing may still apply.
// A one-off explicit --model differs from the stored override and is unaffected.
function isHostAutoSelection(sessionLookup, current) {
  if (sessionLookup?.status !== "found" || !current?.model) return false;
  const entry = sessionLookup.entry;
  if (isProtectedUserSessionSelection(entry)) return false;
  const auto = clean(entry?.modelOverrideSource) === "auto" || hasSessionAutoModelFallbackProvenance(entry);
  if (!auto) return false;
  const stored = selection(entry?.providerOverride, entry?.modelOverride);
  if (!stored?.model || stored.model.toLowerCase() !== current.model.toLowerCase()) return false;
  return !stored.provider || !current.provider || stored.provider.toLowerCase() === current.provider.toLowerCase();
}

// 2.2.0 (M1 step 3): the decision order lives in src/core/decide.js. This
// adapter turns the OpenClaw hook event and context into a DecisionRequest,
// runs decide(), and turns the response back into the hook's return value.
// It keeps the OpenClaw-only concerns: preflight caching, duplicate-prompt
// suppression, session-store provenance and the routing record.

// Session-store provenance (C5) and hook context (C4) → `requested`.
function requestedSelection(current, sessionLookup, hostDefault) {
  if (current && sessionLookup?.status === "found" && isProtectedUserSessionSelection(sessionLookup.entry)) {
    return { ref: current.ref, provider: current.provider, model: current.model, source: "user", pinSource: sessionLookup.source };
  }
  if (isRequestSelection(current, hostDefault) && !isHostAutoSelection(sessionLookup, current)) {
    return { ref: current.ref, provider: current.provider, model: current.model, source: "request" };
  }
  if (!current) return { ref: null, provider: null, model: null, source: "none" };
  return { ref: current.ref, provider: current.provider, model: current.model, source: isHostAutoSelection(sessionLookup, current) ? "auto" : "default" };
}

// Free 2.7.0-rc.2: a host that marks the run's model as chosen by the user in
// the hook context (modelOverrideSource "user") makes it explicit: a work class
// or engine choice does not replace it.
function markExplicit(requested, event, context) {
  if (!requested?.ref) return requested;
  const source = clean(context?.modelOverrideSource) || clean(event?.modelOverrideSource);
  return source === "user" ? { ...requested, explicit: true } : requested;
}

export function applyDecision(response) {
  const d = response?.decision;
  // 2.7.1-rc.2: the host fallback chain without refused providers, only when the
  // decision removed something (an empty list: every fallback was refused).
  const chain = Array.isArray(d?.fallbacks) ? { fallbacksOverride: [...d.fallbacks] } : {};
  if (!d || d.action !== "route") return Object.keys(chain).length ? chain : PASSTHROUGH;
  return { ...(d.model ? { modelOverride: d.model } : {}), ...(d.provider ? { providerOverride: d.provider } : {}), ...chain };
}

export function createInterceptor({ config, hostConfig, logger, seam, version, audit, governedEscalation = null, requestCorrelation = null, availability = null, lineageResolver = null, usageEvents = null, fallbackLogger = null, hostSession = null, paths = null, onLabelSeen = null, pinLifetime = null, pricing = null }) {
  const recent = new Map();
  // Preflight cache (2.4.0-rc.2): the decision made at before_agent_reply is
  // HELD with a `commit` that writes its routing record, and is written only when
  // before_model_resolve consumes it. A bypassed or replaced preflight is written
  // once, marked superseded by the decision that replaced it, so a model call
  // always maps to exactly one non-superseded routing record. An entry is
  // reachable under a runId key (both hooks carry it), the prompt fingerprint, and
  // a short-window session key (a prompt-format difference between the hooks).
  const preflight = new Map();
  const windowMs = 60_000;
  const sessionWindowMs = 5_000;
  const runOf = (event, context) => clean(context?.runId) || clean(event?.runId);
  const sessionOf = (event, context) => clean(context?.sessionKey) || clean(event?.sessionKey);
  const pinApplied = (decision) => decision?.pins?.task?.status === "applied" || decision?.pins?.all?.status === "applied";
  const modelOf = (context) => `${clean(context?.modelProviderId) ?? ""}/${clean(context?.modelId) ?? ""}`;
  const dropEntry = (entry) => { for (const key of entry.keys) if (preflight.get(key) === entry) preflight.delete(key); };
  // Write a held preflight record that will not be consumed (superseded, or
  // expired with no model call) and release its duplicate-prompt claim.
  const retire = (entry, supersededBy = null) => {
    dropEntry(entry);
    if (entry.fp && entry.decision?.requestId && recent.get(entry.fp)?.requestId === entry.decision.requestId) recent.delete(entry.fp);
    try { entry.commit?.(supersededBy ? { superseded: true, supersededBy } : { unconsumed: true, at: entry.at }); } catch {}
  };
  // 2.6.1: runs whose model hook has already made or taken a decision. A host may
  // run the reply-claim hook (the preflight) AFTER the model hook of the same run;
  // that preflight is then never consumed, so it must not write a decision of its
  // own (it would stay without a model call). Bounded; entries expire.
  const modelHookRuns = new Map();
  const modelHookRunTtlMs = 600_000;
  const noteModelHookRun = (run) => {
    if (!run) return;
    modelHookRuns.delete(run);
    modelHookRuns.set(run, Date.now());
    while (modelHookRuns.size > 4096) modelHookRuns.delete(modelHookRuns.keys().next().value);
  };
  const modelHookRan = (run) => Boolean(run) && modelHookRuns.has(run) && Date.now() - modelHookRuns.get(run) <= modelHookRunTtlMs;
  const sweep = () => {
    const now = Date.now();
    for (const entry of new Set(preflight.values())) if (now - entry.at > windowMs) retire(entry);
    for (const [run, at] of modelHookRuns) if (now - at > modelHookRunTtlMs) modelHookRuns.delete(run);
  };
  // 2.1.3: emit SESSION_PIN_STORE_ABSENT at most once per gateway run so the
  // inert legacy sessions.json pin path is observable instead of silent.
  let sessionPinStoreSignaled = false;
  const fingerprint = (event, context) => clean(event?.prompt) && clean(context?.sessionKey)
    ? crypto.createHash("sha256").update(`${context.sessionKey}\0${event.prompt}`).digest("hex") : null;
  // M6 §5.1/§5.2: resolve a family pin or a `family:` configured route to the
  // newest configured+allowed member, SYNCHRONOUSLY, via the existing lineage
  // resolver over the host allowlist. No live pricing catalog is fetched on the
  // hot path (preserving §3.1's one-stat-per-decision cost model), so ordering
  // is configured-order; release-date ordering still applies on the async
  // failover path. An unresolvable family fails loudly (never a silent model).
  const familyResolver = (family, agentId) => resolveLineage({
    lineage: family,
    allowedModels: configuredModels(hostConfig, agentId),
    catalog: [],
    unavailable: (provider) => availability?.unavailable(provider) ?? false,
  });
  // Free 2.6.0 image guard: model input modalities from the host's model
  // definitions, else the public catalog the pricing service has in memory.
  const modelInputs = createModelInputs({ hostConfig, pricing });
  const core = createDecisionCore({ policy: config, version,
    services: { audit, seam, availability, lineageResolver, familyResolver, usageEvents, fallbackLogger, governedEscalation, paths, pinLifetime, modelInputs } });

  // 2.6.1: the host session read may be asynchronous; it is awaited before the
  // decision core runs and handed in, and is used where the core reads
  // `requested`, as before.
  async function readHostSession(context) {
    let host = null;
    try { host = typeof hostSession === "function" ? hostSession() : hostSession; } catch { host = null; }
    return readHostSessionEntry(host, context);
  }

  function readSession(context, hostLookup) {
    const sessionLookup = readSessionSelection(hostConfig, context, { hostLookup });
    // 2.1.3/2.1.4: if neither the host session accessor nor the legacy
    // sessions.json can be read, user pins cannot be recognised by provenance.
    // Surface that once per gateway run instead of silently.
    if (!sessionPinStoreSignaled && sessionLookup?.status === "read_error") {
      sessionPinStoreSignaled = true;
      emit(audit, EVENTS.SESSION_PIN_STORE_ABSENT, { outcome: OUTCOMES.NOOP, principal: { source: "plugin" },
        details: { storePath: sessionLookup.storePath, reason: sessionLookup.error, ...(sessionLookup.hostError ? { hostError: sessionLookup.hostError } : {}),
          note: "session pin store unreadable (no host session accessor and no legacy sessions.json); only model selections that differ from the agent default are honored, via request_selection" } });
      try { fallbackLogger?.warn?.(`togglelogic: session pin store not readable (${sessionLookup.storePath}); a user pin equal to the agent default cannot be recognised. Selections that differ from the default are still honored.`); } catch {}
    }
    return sessionLookup;
  }

  // Host reads stay lazy: the core reads `requested`, `candidates` and
  // `fallbacks` at the point in the decision order where 2.1.x read them.
  function toDecisionRequest(event, context, decision, preflight = false, hostLookup = null) {
    const memo = {};
    const once = (key, fn) => (key in memo ? memo[key] : (memo[key] = fn()));
    const defaultRef = () => hostDefaultModelRef(hostConfig, context?.agentId);
    const session = () => once("session", () => readSession(context, hostLookup));
    return {
      apiVersion: "togglelogic.decision/v1",
      requestId: decision.requestId,
      agent: context?.agentId,
      get defaultRef() { return defaultRef(); },
      get requested() { return once("requested", () => markExplicit(requestedSelection(selection(context?.modelProviderId, context?.modelId), session(), defaultRef()), event, context)); },
      // Free 2.7.0-rc.2: the run's credential binding (routing/provider-guard.js).
      get credentialBinding() { return once("credentialBinding", () => runCredentialBinding({ context, sessionEntry: session()?.status === "found" ? session().entry : null, hostConfig })); },
      get candidates() { return once("candidates", () => configuredModels(hostConfig, context?.agentId)); },
      get fallbacks() { return once("fallbacks", () => hostFallbacks(hostConfig, context?.agentId)); },
      get routeHint() { return once("routeHint", () => readRouteHint(event?.metadata?.routeHint)); },
      host: { event, context },
      ...(preflight ? { preflight: true } : {}),
    };
  }

  const beforeModelResolve = async function beforeModelResolve(event = {}, context = {}, preflightResult = null) {
    sweep();
    requestCorrelation?.noteHook?.(event, context);
    requestCorrelation?.sweep?.();
    const preflightKey = fingerprint(event, context);
    const run = runOf(event, context);
    const session = sessionOf(event, context);
    if (!preflightResult) noteModelHookRun(run);
    const candidates = [[run && `run:${run}`, windowMs], [preflightKey && `fp:${preflightKey}`, windowMs], [session && `sess:${session}`, sessionWindowMs]];
    // The preflight itself never consumes the cache; only the model hook does.
    let cached = null; let stale = null;
    for (const [key, maxAge] of candidates) {
      const entry = key && !preflightResult && preflight.get(key);
      if (!entry || Date.now() - entry.at > maxAge) continue;
      if (key.startsWith("sess:") && (entry.model !== modelOf(context) || (entry.run && run && entry.run !== run))) continue;
      // 2.5.0-rc.2: a held preflight that took an owner pin is not handed to a
      // later attempt of its run for another model (a host fallback candidate):
      // it is written superseded and the fresh decision lets the pin yield.
      if (entry.model !== modelOf(context) && pinApplied(entry.decision)) { stale ||= entry; continue; }
      // 2.7.0-rc.2: a held work class or engine choice was made for another model
      // than the one this attempt carries (e.g. an explicit model the preflight
      // could not see): decide again so the provider guard sees this attempt.
      if (entry.model !== modelOf(context) && GUARDED_REASONS[entry.decision?.selectionReason]) { stale ||= entry; continue; }
      const providerUnavailable = availability?.unavailable(entry.decision?.selectedProvider)
        || availability?.unavailable(context?.modelProviderId || hostDefaultModelRef(hostConfig, context?.agentId)?.split("/")[0]);
      if (providerUnavailable) { stale ||= entry; continue; }
      cached = entry; break;
    }
    if (cached) {
      dropEntry(cached);
      // The model hook took a held preflight's pin: this attempt is the run's pinned one.
      if (pinApplied(cached.decision)) core.notePinnedRun(run, selection(context?.modelProviderId, context?.modelId)?.ref, cached.decision.selectedModel);
      if (cached.commit) cached.commit({ event, context });
      if (preflightResult) preflightResult.decision = cached.decision;
      return cached.override;
    }
    const decision = newDecision({ event, hookContext: context, mode: config.mode, version });
    // Cache bypassed (e.g. provider unavailable): the stale preflight is written
    // once as superseded by this fresh decision.
    if (stale) retire(stale, decision.requestId);
    // 2.4.0-rc.5: the record is written when the decision is made, as
    // `outcome: "pending"` until its model call settles it, and ONE outcome line
    // (model_call, no_model_call, superseded, handled_without_model) is appended
    // when it does. Nothing is held in memory only: a record still pending when
    // the process stops gets "interrupted_by_restart" at the next start. Without a
    // correlation store nothing can settle a record, so none is marked pending.
    const writeRecord = (extra = {}) => { void Promise.resolve(logger.write({ ...decision, ...extra })).catch(() => {}); };
    const outcomeSink = logger.outcomes ?? logger; // rc.6: the sibling outcomes file; one line per requestId, none in the routing log
    const writeOutcome = (extra) => { void Promise.resolve(outcomeSink.write(outcomeLine(decision, extra))).catch(() => {}); };
    const settles = Boolean(requestCorrelation?.hold);
    const writePending = () => writeRecord(settles ? { outcome: "pending" } : {});
    // 2.5.0-rc.3: a further model call that reaches this decision after it was
    // settled (a host retry in the same run, or the call of a repeat prompt it
    // suppressed) gets its own record: the same routing, a new requestId,
    // `duplicateOf` this decision, written settled model_call.
    const fork = () => {
      const { requestId, timestamp } = newDecision({ event, hookContext: context, mode: config.mode, version });
      const repeat = { ...decision, requestId, timestamp, durationMs: 0, duplicateOf: decision.requestId };
      void Promise.resolve(logger.write({ ...repeat, outcome: "pending" })).catch(() => {});
      void Promise.resolve(outcomeSink.write(outcomeLine(repeat, { outcome: "model_call" }))).catch(() => {});
      return requestId;
    };
    const holdFor = (e, c, extra = {}) => ({ run: runOf(e, c), session: sessionOf(e, c), fork, scheduled: clean(c?.trigger) === "cron", ...extra });
    const awaitModelCall = (e = event, c = context) => { if (settles) requestCorrelation.hold(decision, writeOutcome, holdFor(e, c)); };
    const record = () => {
      finalizeDecision(decision);
      if (preflightResult) {
        writePending();
        preflightResult.decision = decision;
        let ended = false;
        preflightResult.commit = ({ event: e = event, context: c = context, superseded = false, supersededBy = null, unconsumed = false, handled = false, at = null } = {}) => {
          if (ended) return;
          if (superseded) { ended = true; return writeOutcome({ superseded: true, ...(supersededBy ? { supersededBy } : {}), outcome: "superseded" }); }
          // 2.4.1-rc.2: a preflight not consumed within its window is not closed
          // yet if no other decision holds its turn identity: its model call may
          // still be running (a long call) or arrive without a model hook. It waits
          // like any decision, from its decision time, and is settled model_call by
          // its cost row or no_model_call by the timer after the settle window.
          // When another decision already holds the identity (the model hook ran
          // before this preflight), that decision routed the call: this preflight
          // ends now and never takes the identity over.
          if (unconsumed) {
            ended = true;
            if (settles && requestCorrelation.remember(decision, e, c, { ifAbsent: true })) {
              return requestCorrelation.hold(decision, ({ outcome, ...rest }) => writeOutcome(outcome === "no_model_call" ? { unconsumed: true, outcome, ...rest } : { outcome, ...rest }), holdFor(e, c, { at }));
            }
            return writeOutcome({ unconsumed: true, outcome: "no_model_call" });
          }
          // The model hook may carry no turn identity while the preflight did: the
          // decision must still be found by the identity the host's output carries.
          requestCorrelation?.remember(decision, e, c, e !== event || c !== context ? { alias: { event, context } } : undefined);
          ended = true;
          if (handled) return writeOutcome({ outcome: "handled_without_model" });
          awaitModelCall(e, c);
        };
        return;
      }
      requestCorrelation?.remember(decision, event, context);
      writePending();
      awaitModelCall();
    };
    emit(audit, EVENTS.ROUTING_HOOK_FIRE, { outcome: OUTCOMES.SUCCESS, principal: { source: "agent" }, subject: { hook: "before_model_resolve" }, details: { mode: config.mode }, correlationId: decision.requestId });

    // Duplicate-prompt suppression (C7): a repeat of the same prompt in the
    // same session within the window passes through without a second record.
    const beforeDispatch = () => {
      const key = fingerprint(event, context);
      const now = Date.now();
      for (const [item, seen] of recent) if (now - seen.at > windowMs) recent.delete(item);
      const prior = key && recent.get(key);
      if (prior) {
        // The suppressed repeat's model call is keyed to the decision that
        // suppressed it, not left without an id.
        const priorId = prior.requestId;
        const link = (e, c) => requestCorrelation?.remember({ requestId: priorId }, e, c, { duplicateOf: true });
        if (!priorId) return false;
        if (preflightResult) preflightResult.commit = ({ event: e = event, context: c = context, superseded = false } = {}) => { if (!superseded) link(e, c); };
        else link(event, context);
        return false;
      }
      if (key) recent.set(key, { at: now, requestId: decision.requestId });
      return true;
    };

    const hostLookup = await readHostSession(context);
    const response = await core.decide(toDecisionRequest(event, context, decision, Boolean(preflightResult), hostLookup), { decision, record, beforeDispatch });
    // M6 §7: report to the taskPins capability gate that a labelled turn actually
    // reached the engine (flips its reason no-task-labels-seen -> active).
    if (response?.pins?.labelSeen) { try { onLabelSeen?.(); } catch {} }
    return applyDecision(response);
  };

  async function safeResolve(event = {}, context = {}, preflightResult = null) {
    try { return await beforeModelResolve(event, context, preflightResult); }
    catch {
      // The host routing hook is fail-soft even when a seam or dependency fails.
      const decision = newDecision({ event, hookContext: context, mode: config.mode, version });
      decision.selectedModel = selection(context?.modelProviderId, context?.modelId)?.ref || hostDefaultModelRef(hostConfig, context?.agentId);
      decision.selectedProvider = decision.selectedModel?.split("/")[0] ?? null;
      decision.selectionReason = "fallback_unresolved";
      core.unresolved(decision, "routing_hook_error");
      try { finalizeDecision(decision); void Promise.resolve(logger.write(decision)).catch(() => {}); } catch {}
      return PASSTHROUGH;
    }
  }
  safeResolve.preflight = async (event = {}, context = {}) => {
    sweep();
    const key = fingerprint(event, context);
    // 2.6.1: the model hook of this run already ran (the host called the
    // reply-claim hook after it). Its decision routes the run's model call: no
    // second decision, so one turn keeps one routing record and one outcome.
    if (modelHookRan(runOf(event, context))) {
      const invitation = governedEscalation?.pendingInvitation(context);
      if (invitation) return { handled: true, reply: { text: invitation }, reason: "togglelogic_owner_approval_required" };
      return { handled: false };
    }
    const result = {};
    const override = await safeResolve(event, context, result);
    const invitation = governedEscalation?.pendingInvitation(context);
    if (invitation) {
      if (key) recent.delete(key);
      // The turn ends here with no model call: write the decision as made.
      try { result.commit?.({ handled: true }); } catch {}
      return { handled: true, reply: { text: invitation }, reason: "togglelogic_owner_approval_required" };
    }
    const run = runOf(event, context);
    const session = sessionOf(event, context);
    const keys = [key && `fp:${key}`, run && `run:${run}`, session && `sess:${session}`].filter(Boolean);
    if (keys.length) {
      const entry = { override, decision: result.decision, commit: result.commit, at: Date.now(), keys, fp: key, run, model: modelOf(context) };
      // A repeat suppressed by C7 has no decision of its own: keep the held
      // original rather than replace it. Otherwise a replaced hold is written
      // once, superseded by the new decision.
      const held = new Set(keys.map((k) => preflight.get(k)).filter(Boolean));
      if (!(result.decision) && held.size) return { handled: false };
      for (const old of held) retire(old, result.decision?.requestId ?? null);
      for (const k of keys) preflight.set(k, entry);
    } else if (result.commit) { try { result.commit(); } catch {} }
    return { handled: false };
  };

  // Retires held preflight decisions whose settle window has ended (also run by the host timer).
  safeResolve.sweep = sweep;

  return safeResolve;
}
