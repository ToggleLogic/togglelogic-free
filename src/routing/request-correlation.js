/*
 * ToggleLogic (Free Tier) — routing request correlation.
 * (c) 2026 Motherboard, Inc. Source-available under the ToggleLogic Free-Tier
 * License (see LICENSE); all rights reserved.
 * PATENT PENDING.
 */

// Per-registration, bounded correlation state. Never guess from a session alone:
// overlapping or later turns in the same session must not inherit another ID.
const clean = (value) => typeof value === "string" && value.trim() ? value.trim() : null;
function keyOf(event, context) {
  const run = clean(context?.runId) || clean(event?.runId);
  if (run) return JSON.stringify(["run", run]);
  const turn = clean(context?.turnId) || clean(event?.turnId);
  const session = clean(context?.sessionKey) || clean(event?.sessionKey)
    || clean(context?.sessionId) || clean(event?.sessionId);
  return turn && session ? JSON.stringify(["turn", session, turn]) : null;
}

// 2.4.0-rc.4/rc.5: besides mapping a model call to its decision, this tracks (a) which
// turn identities ToggleLogic's routing hooks actually ran for, so a model call
// that carries an identity no hook ever saw is typed "routing-hook-not-invoked"
// instead of a silent null, and (b) decisions awaiting their model call, so each
// routing record ends with ONE terminal outcome line (2.4.0-rc.5: the record itself
// is written at decision time and is never held in memory).
export function createRequestCorrelation({ now = Date.now, ttlMs = 3_600_000, maxEntries = 4096, settleTtlMs = 600_000 } = {}) {
  const entries = new Map();
  const seen = new Map();
  const pending = new Map();
  function prune() {
    for (const [key, entry] of entries) {
      if (now() - entry.at >= ttlMs) entries.delete(key);
    }
    for (const [key, at] of seen) {
      if (now() - at >= ttlMs) seen.delete(key);
    }
  }
  function settle(requestId, outcome) {
    const held = requestId && pending.get(requestId);
    if (!held) return false;
    pending.delete(requestId);
    try { held.write({ outcome }); } catch { /* the outcome write is best effort */ }
    return true;
  }
  function sweep() {
    for (const [requestId, held] of [...pending]) {
      if (now() - held.at >= settleTtlMs) settle(requestId, "no_model_call");
    }
  }
  return {
    // The routing hooks call this for every invocation that carries an identity,
    // whether or not a decision is later remembered for it.
    noteHook(event, context) {
      const key = keyOf(event, context);
      if (!key) return;
      seen.delete(key);
      seen.set(key, now());
      while (seen.size > maxEntries) seen.delete(seen.keys().next().value);
    },
    // Track a decision whose record is already on disk as "pending" until its
    // model call arrives (outcome "model_call") or the settle window ends
    // (outcome "no_model_call"). `write({ outcome })` appends the single outcome
    // line; it is called at most once per requestId.
    // `at` (2.4.1-rc.2) starts the settle window earlier than now, e.g. at the
    // decision time of a held preflight handed over after its own window.
    hold(decision, write, { at = null } = {}) {
      if (!decision?.requestId) return;
      sweep();
      pending.set(decision.requestId, { write, at: Number.isFinite(at) ? at : now() });
    },
    settle(requestId, outcome) { return settle(requestId, outcome); },
    sweep,
    // Settle every tracked decision now (a test or an orderly stop).
    flush(outcome = "unsettled_at_flush") {
      for (const requestId of [...pending.keys()]) settle(requestId, outcome);
    },
    pendingCount() { return pending.size; },
    // `duplicateOf: true` marks an id carried from an earlier decision that
    // suppressed this repeat prompt (C7): the call is keyed to that decision
    // instead of being written with no id.
    // `alias` names a second event/context (the preflight's) whose identity the
    // host's later output may carry instead; the decision is remembered under it too.
    // `ifAbsent` (2.4.1-rc.2) never replaces a decision already remembered for the
    // identity. Returns whether the decision is now remembered under it.
    remember(decision, event, context, { duplicateOf = false, alias = null, ifAbsent = false } = {}) {
      prune();
      if (alias && decision?.requestId) {
        const aliasKey = keyOf(alias.event, alias.context);
        if (aliasKey && !entries.has(aliasKey)) {
          entries.set(aliasKey, { requestId: decision.requestId, superseded: [], duplicateOf, at: now() });
          seen.set(aliasKey, now());
        }
      }
      const key = keyOf(event, context);
      if (!key || !decision?.requestId) return false;
      const previous = entries.get(key);
      if (ifAbsent && previous) return false;
      // An overwrite keeps the ids it replaced so the cost row can carry them.
      const superseded = previous
        ? [...previous.superseded, ...(previous.requestId !== decision.requestId ? [previous.requestId] : [])] : [];
      entries.delete(key);
      entries.set(key, { requestId: decision.requestId, superseded, duplicateOf, at: now() });
      seen.delete(key);
      seen.set(key, now());
      while (entries.size > maxEntries) entries.delete(entries.keys().next().value);
      return true;
    },
    lookup(event, context) {
      prune();
      sweep();
      const key = keyOf(event, context);
      const entry = key && entries.get(key);
      // The model call arrived: the decision that routed it is settled.
      if (entry) settle(entry.requestId, "model_call");
      return entry ? {
        requestId: entry.requestId,
        ...(entry.superseded.length ? { supersededRequestIds: [...entry.superseded] } : {}),
        ...(entry.duplicateOf ? { requestIdReason: "duplicate-prompt-suppressed" } : {}),
      } : {
        requestId: null,
        // "routing-hook-not-invoked": a model call whose turn identity no ToggleLogic
        // routing hook ever ran for, i.e. the host called the model without routing.
        // "routing-decision-unavailable" is now only a decision that WAS made for
        // this identity and could not be found (should not occur).
        requestIdReason: !key ? "turn-identity-unavailable"
          : seen.has(key) ? "routing-decision-unavailable" : "routing-hook-not-invoked",
      };
    },
  };
}
