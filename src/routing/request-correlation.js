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
//
// 2.6.0-rc.2: a turn can be answered without its own run calling a model: a
// plugin claims the turn (before_agent_reply) and replies with the output of a
// child run (a skill or sub-agent), so the final reply carries another run id,
// or none. A final reply therefore also ends, after the same grace, every
// waiting decision of its session whose run has not started a model attempt
// (llm_input, observed by `noteAttempt`). A run that has started an attempt is
// live: only its own final reply, its call row or the ceiling settle it. An
// attempt or a routing hook for the run inside the grace cancels the end.
//
// 2.7.0-rc.2: a run can also fail before any model call (the host refuses it,
// e.g. its credentials cannot serve the model). The host then sends no reply and
// no call row. `endRunError()` takes the host's run-error signal (an agent end
// with an error, or a scheduled run that finished in error) and ends, after the
// same grace, the waiting decisions of that run that never started a model
// attempt; they settle no_model_call with settleReason "run_error" instead of
// waiting for the ceiling. A run that started an attempt is never ended this way.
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
  // Runs that started a model attempt (llm_input): run -> time.
  const attempted = new Map();
  function prune() {
    // A settled decision's identity goes after `ttlMs` idle. A waiting one is kept
    // only while it can still settle: the ceiling settles it, so no identity is
    // kept reachable past the ceiling plus `ttlMs`.
    for (const [key, entry] of entries) {
      const held = pending.get(entry.requestId);
      if (held ? now() - held.at >= settleCeilingMs + ttlMs : now() - entry.at >= ttlMs) entries.delete(key);
    }
    for (const [run, at] of attempted) {
      if (now() - at >= Math.max(ttlMs, settleCeilingMs)) attempted.delete(run);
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
  // A routing hook or a model attempt of a run cancels an end that only another
  // run's final reply gave its decisions.
  function liveAgain(run) {
    if (!run) return;
    for (const held of pending.values()) if (held.replyOnly && held.run === run) { held.endedAt = null; held.replyOnly = false; held.endReason = null; }
  }
  function sweep() {
    const reachable = new Set();
    for (const entry of entries.values()) reachable.add(entry.requestId);
    for (const [requestId, held] of [...pending]) {
      const age = now() - held.at;
      if (!reachable.has(requestId)) {
        if (age >= settleTtlMs) settle(requestId, "no_model_call");
      } else if (held.endedAt !== null && held.replyOnly && attempted.has(held.run)) {
        held.endedAt = null; held.replyOnly = false; held.endReason = null;   // its run started a model attempt: it is live
      } else if (held.endedAt !== null && now() - held.endedAt >= runEndGraceMs) {
        settle(requestId, "no_model_call", { settleReason: held.endReason ?? "run_ended" });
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
      liveAgain(clean(context?.runId) || clean(event?.runId));
    },
    // llm_input observer: the run started a model attempt, so it is live. Observe only.
    noteAttempt(event, context) {
      const run = clean(context?.runId) || clean(event?.runId);
      if (!run) return;
      attempted.delete(run);
      attempted.set(run, now());
      while (attempted.size > maxEntries) attempted.delete(attempted.keys().next().value);
      liveAgain(run);
    },
    // reply_payload_sending observer: the final reply of a run ends it. Its
    // decisions still waiting are settled no_model_call after `runEndGraceMs`
    // (a cost row that arrives in the grace settles model_call instead).
    // 2.6.0-rc.2: the final reply also ends its session's waiting decisions whose
    // run never started a model attempt (the turn was answered by a child run).
    endRun(event, context) {
      if (event?.kind !== "final") return;
      const run = clean(event?.runId) || clean(context?.runId);
      const session = clean(event?.sessionKey) || clean(context?.sessionKey);
      if (!run && !session) return;
      for (const held of pending.values()) {
        if (held.endedAt !== null) continue;
        if (run && held.run === run) { held.endedAt = now(); held.endReason = null; }
        else if (session && held.session === session && held.run && !attempted.has(held.run)) {
          held.endedAt = now(); held.replyOnly = true;
        }
      }
    },
    // 2.7.0-rc.2: the host reports that a run ended in an error. `run` ends the
    // waiting decisions of that run id; `session` (a scheduled run's own session)
    // ends the waiting decisions of scheduled runs in that session. Only a decision
    // whose run never started a model attempt is ended; it settles no_model_call
    // "run_error" after the grace unless a hook or an attempt of its run comes first.
    endRunError({ run = null, session = null } = {}) {
      const r = clean(run); const s = clean(session);
      if (!r && !s) return 0;
      let ended = 0;
      for (const held of pending.values()) {
        if (held.endedAt !== null) continue;
        const matches = (r && held.run === r) || (s && held.scheduled && held.session === s);
        if (!matches || (held.run && attempted.has(held.run))) continue;
        held.endedAt = now(); held.replyOnly = true; held.endReason = "run_error"; ended++;
      }
      return ended;
    },
    // Track a decision whose record is already on disk as "pending" until it
    // settles (see above). `write({ outcome, ... })` appends the single outcome
    // line; it is called at most once per requestId.
    // `at` (2.4.1-rc.2) starts the settle window earlier than now, e.g. at the
    // decision time of a held preflight handed over after its own window.
    // `run`/`session` (2.5.0-rc.3) name the run that can still make its call.
    // `fork()` (2.5.0-rc.3) writes a new routing record, linked to this one by
    // `duplicateOf` and settled model_call, and returns its requestId.
    // `scheduled` (2.7.0-rc.2) marks a decision of a scheduled run (host trigger "cron").
    hold(decision, write, { at = null, run = null, session = null, fork = null, scheduled = false } = {}) {
      if (!decision?.requestId) return;
      sweep();
      pending.set(decision.requestId, { write, at: Number.isFinite(at) ? at : now(), run: clean(run), session: clean(session),
        fork: typeof fork === "function" ? fork : null, endedAt: null, replyOnly: false, endReason: null, scheduled: scheduled === true });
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
