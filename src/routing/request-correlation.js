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
//
// 2.5.0-rc.3: the host reports a model call (llm_output) once per run attempt,
// when the attempt settles, and one attempt can run for many minutes. So a
// decision that a live run can still reach is never settled no_model_call by
// age. It settles model_call when its call row arrives, no_model_call when its
// run's final reply is sent (reply_payload_sending kind "final", matched by run
// id), and, if neither happens, "unsettled_at_ceiling" after `settleCeilingMs`.
// A new run in the same session is NOT taken as the end of the earlier run:
// runs of one session may overlap. Only a
// decision no identity leads to any more (its identity now routes another
// decision, or it had none) is settled no_model_call after `settleTtlMs`.
// A model call that reaches a decision which is already settled (a host retry
// in the same run, or the call of a suppressed repeat prompt) gets its own
// routing record linked by `duplicateOf`, so call rows and model_call outcomes
// stay one to one.
export const SETTLE_CEILING_MS = 7_200_000;
export const RUN_END_GRACE_MS = 120_000;
export function createRequestCorrelation({ now = Date.now, ttlMs = 3_600_000, maxEntries = 4096, settleTtlMs = 600_000,
  settleCeilingMs = SETTLE_CEILING_MS, runEndGraceMs = RUN_END_GRACE_MS } = {}) {
  const entries = new Map();
  const seen = new Map();
  const pending = new Map();
  // Settled decisions that can still be reached: requestId -> { fork, at }.
  const settled = new Map();
  // One lookup per host event: every llm_output handler gets the same answer.
  const answered = new WeakMap();
  function prune() {
    for (const [key, entry] of entries) {
      if (now() - entry.at >= ttlMs && !pending.has(entry.requestId)) entries.delete(key);
    }
    for (const [key, at] of seen) {
      if (now() - at >= ttlMs) seen.delete(key);
    }
    for (const [requestId, done] of settled) {
      if (now() - done.at >= ttlMs) settled.delete(requestId);
    }
  }
  function settle(requestId, outcome, extra = null) {
    const held = requestId && pending.get(requestId);
    if (!held) return false;
    pending.delete(requestId);
    if (held.fork) {
      settled.set(requestId, { fork: held.fork, at: now() });
      while (settled.size > maxEntries) settled.delete(settled.keys().next().value);
    }
    try { held.write({ outcome, ...(extra ?? {}) }); } catch { /* the outcome write is best effort */ }
    return true;
  }
  function sweep() {
    const reachable = new Set();
    for (const entry of entries.values()) reachable.add(entry.requestId);
    for (const [requestId, held] of [...pending]) {
      const age = now() - held.at;
      if (!reachable.has(requestId)) {
        if (age >= settleTtlMs) settle(requestId, "no_model_call");
      } else if (held.endedAt !== null && now() - held.endedAt >= runEndGraceMs) {
        settle(requestId, "no_model_call", { settleReason: "run_ended" });
      } else if (age >= settleCeilingMs) {
        settle(requestId, "unsettled_at_ceiling", { settleReason: "settle_ceiling", settleCeilingMs });
      }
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
      const entry = entries.get(key);
      if (entry) entry.at = now();
    },
    // reply_payload_sending observer: the final reply of a run ends it. Its
    // decisions still waiting are settled no_model_call after `runEndGraceMs`
    // (a cost row that arrives in the grace settles model_call instead).
    endRun(event, context) {
      if (event?.kind !== "final") return;
      const run = clean(event?.runId) || clean(context?.runId);
      if (!run) return;
      for (const held of pending.values()) if (held.run === run && held.endedAt === null) held.endedAt = now();
    },
    // Track a decision whose record is already on disk as "pending" until it
    // settles (see above). `write({ outcome, ... })` appends the single outcome
    // line; it is called at most once per requestId.
    // `at` (2.4.1-rc.2) starts the settle window earlier than now, e.g. at the
    // decision time of a held preflight handed over after its own window.
    // `run`/`session` (2.5.0-rc.3) name the run that can still make its call.
    // `fork()` (2.5.0-rc.3) writes a new routing record, linked to this one by
    // `duplicateOf` and settled model_call, and returns its requestId.
    hold(decision, write, { at = null, run = null, session = null, fork = null } = {}) {
      if (!decision?.requestId) return;
      sweep();
      pending.set(decision.requestId, { write, at: Number.isFinite(at) ? at : now(), run: clean(run), session: clean(session),
        fork: typeof fork === "function" ? fork : null, endedAt: null });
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
    // Read the decision for an identity without settling anything.
    peek(event, context) {
      const key = keyOf(event, context);
      const entry = key && entries.get(key);
      return entry ? { requestId: entry.requestId } : { requestId: null };
    },
    lookup(event, context) {
      if (event && typeof event === "object" && answered.has(event)) return answered.get(event);
      prune();
      sweep();
      const key = keyOf(event, context);
      const entry = key && entries.get(key);
      let result;
      if (entry) {
        entry.at = now();
        // The model call arrived: the decision that routed it is settled.
        if (settle(entry.requestId, "model_call") || !settled.has(entry.requestId)) {
          result = {
            requestId: entry.requestId,
            ...(entry.superseded.length ? { supersededRequestIds: [...entry.superseded] } : {}),
            ...(entry.duplicateOf ? { requestIdReason: "duplicate-prompt-suppressed" } : {}),
          };
        } else {
          // Its decision is already settled: this call gets its own record.
          const done = settled.get(entry.requestId);
          done.at = now();
          let forked = null;
          try { forked = done.fork(); } catch { forked = null; }
          result = forked
            ? { requestId: forked, duplicateOf: entry.requestId, requestIdReason: entry.duplicateOf ? "duplicate-prompt-suppressed" : "repeat-model-call" }
            : { requestId: entry.requestId, ...(entry.duplicateOf ? { requestIdReason: "duplicate-prompt-suppressed" } : {}) };
        }
      } else {
        result = {
          requestId: null,
          // "routing-hook-not-invoked": a model call whose turn identity no ToggleLogic
          // routing hook ever ran for, i.e. the host called the model without routing.
          // "routing-decision-unavailable" is now only a decision that WAS made for
          // this identity and could not be found (should not occur).
          requestIdReason: !key ? "turn-identity-unavailable"
            : seen.has(key) ? "routing-decision-unavailable" : "routing-hook-not-invoked",
        };
      }
      if (event && typeof event === "object") answered.set(event, result);
      return result;
    },
  };
}
