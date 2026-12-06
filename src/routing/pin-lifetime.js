/*
 * ToggleLogic (Free Tier) — owner-pin task lifetime (a pin that lasts for one task).
 * (c) 2026 Motherboard, Inc. Source-available under the ToggleLogic Free-Tier
 * License (see LICENSE); all rights reserved.
 * PATENT PENDING.
 */

/**
 * Owner-pin task lifetime (Free 2.5.0) — see docs/design/OWNER-PIN-TASK-LIFETIME.md.
 *
 * A pin with lifetime "task" covers ONE run: the first owner run that takes it
 * after set_at_ms (plus that run's fallback attempts and the sub-agent runs it
 * starts). When that run's final reply is delivered, or the run ends with no
 * reply, an error or an abort, the pin is RELEASED and routing returns to the
 * normal precedence. A pin no run takes within the start window LAPSES.
 *
 * Free never writes the consumer's pin file. A release is recorded in Free's
 * own state file, keyed by scope + set_at_ms, so a NEW pin (new set_at_ms) is a
 * new key. Each release writes one `owner_pin_released` audit event and at most
 * one consumer notify.
 *
 * FAIL SAFE: when Free cannot tell whether the covered run completed (state
 * unreadable, or the binding was made by another process, i.e. a restart), the
 * pin is released at the next owner run start rather than kept.
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { resolvePath } from "../path-utils.js";
import { EVENTS, OUTCOMES } from "../audit/audit-events.js";
import { readOwnerPinsSnapshot } from "./owner-pins.js";
import { ttlVerdict } from "./owner-override.js";

export const PIN_LIFETIMES = Object.freeze(["task", "sticky"]);
export const PIN_RELEASED_PRIOR = "pin_released_prior";
export const RELEASE_REASONS = Object.freeze({ TASK_COMPLETE: "task_complete", TASK_FAILED: "task_failed", LAPSED: "lapsed" });
// After an attempt settles (llm_output) with no final reply and no new attempt
// of the same run, the run is taken to have ended.
export const END_GRACE_MS = 120_000;
const STATE_SCHEMA = "togglelogic-pin-lifetime/v1";
const MAX_RECORDS = 256;
const FAILED_STOPS = new Set(["error", "aborted", "timeout"]);

const clean = (value) => typeof value === "string" && value.trim() ? value.trim() : null;

/** The lifetime that applies to a pin: its own field, else the deployment default. */
export function effectiveLifetime(pinLifetime, defaultLifetime = "sticky") {
  if (pinLifetime === undefined || pinLifetime === null) return defaultLifetime === "task" ? "task" : "sticky";
  // An unknown value is read as "task": a typo can never make a pin last longer.
  return pinLifetime === "sticky" ? "sticky" : "task";
}

/** An owner run: host trigger "user", or no trigger at all. */
export function isOwnerRun(context) {
  const trigger = clean(context?.trigger);
  return trigger === null || trigger === "user";
}

/** The host's sub-agent session form: "subagent:" at the start of the key or after the agent prefix. */
export function isSubagentSession(sessionKey) {
  const key = clean(sessionKey)?.toLowerCase();
  return Boolean(key) && /(^|:)subagent:/.test(key);
}

export const recordKey = (scope, setAtMs) => `${scope}@${Number.isFinite(setAtMs) ? setAtMs : "none"}`;

/**
 * @param {{ownerOverride:object, paths?:object|null, clock?:()=>number, audit?:object|null,
 *          notify?:((payload:object)=>void)|null, instanceId?:string, fallbackLogger?:object|null, fsImpl?:object}} opts
 */
export function createPinLifetime({ ownerOverride, paths = null, clock = Date.now, audit = null, notify = null,
  instanceId = crypto.randomBytes(8).toString("hex"), fallbackLogger = null, fsImpl = fs } = {}) {
  const cfg = ownerOverride || {};
  const defaultLifetime = cfg.defaultPinLifetime === "task" ? "task" : "sticky";
  const windowMs = (Number.isFinite(cfg.taskPinStartWindowMinutes) && cfg.taskPinStartWindowMinutes > 0 ? cfg.taskPinStartWindowMinutes : 30) * 60_000;
  const statePath = typeof cfg.lifetimeStatePath === "string" && cfg.lifetimeStatePath ? resolvePath(cfg.lifetimeStatePath, paths) : null;

  const records = new Map();
  let loadedMtime = null;
  let unreadable = false;

  // Merge the file into memory. A release in either copy wins; this process's
  // own bindings win over the file's. A file that exists but cannot be read or
  // parsed sets `unreadable` (fail safe: cannot tell).
  function refresh() {
    if (!statePath) return;
    let mtime;
    try { mtime = fsImpl.statSync(statePath).mtimeMs; }
    catch (error) { if (error?.code === "ENOENT") { loadedMtime = -1; unreadable = false; return; } unreadable = true; return; }
    if (mtime === loadedMtime) return;
    let doc;
    try { doc = JSON.parse(fsImpl.readFileSync(statePath, "utf8")); }
    catch { unreadable = true; loadedMtime = mtime; return; }
    if (!doc || doc.schema !== STATE_SCHEMA || !doc.records || typeof doc.records !== "object") { unreadable = true; loadedMtime = mtime; return; }
    loadedMtime = mtime;
    unreadable = false;
    for (const [key, rec] of Object.entries(doc.records)) {
      if (!rec || typeof rec !== "object") continue;
      const mine = records.get(key);
      if (mine?.state === "released") continue;
      if (rec.state === "released" || !mine) records.set(key, rec);
    }
  }

  function persist() {
    if (!statePath) return false;
    // Keep the newest records; released ones are dropped first.
    if (records.size > MAX_RECORDS) {
      const ordered = [...records.entries()].sort(([, a], [, b]) => (a.state === "released") - (b.state === "released") || (b.bound_at_ms ?? b.released_at_ms ?? 0) - (a.bound_at_ms ?? a.released_at_ms ?? 0));
      records.clear();
      for (const [key, rec] of ordered.slice(0, MAX_RECORDS)) records.set(key, rec);
    }
    const dir = path.dirname(statePath);
    const temp = path.join(dir, `.${path.basename(statePath)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`);
    try {
      fsImpl.mkdirSync(dir, { recursive: true });
      fsImpl.writeFileSync(temp, JSON.stringify({ schema: STATE_SCHEMA, records: Object.fromEntries(records) }), { mode: 0o600 });
      fsImpl.renameSync(temp, statePath);
      loadedMtime = fsImpl.statSync(statePath).mtimeMs;
      unreadable = false;
      return true;
    } catch {
      try { fsImpl.rmSync(temp, { force: true }); } catch {}
      try { fallbackLogger?.warn?.("ToggleLogic owner-pin lifetime: state not written; releases are held in memory"); } catch {}
      return false;
    }
  }

  const targetOf = (scope) => scope.resolvedRef ?? scope.modelRef ?? scope.family ?? null;

  // Release one pin exactly once: record (memory first, then disk), then one
  // audit event, then at most one consumer notify.
  function release(key, facts, reason, detail = null) {
    const prior = records.get(key);
    if (prior?.state === "released") return null;
    const rec = { ...(prior || {}), scope: facts.scope, set_at_ms: facts.set_at_ms ?? null, model_ref: facts.model_ref ?? null,
      state: "released", reason, ...(detail ? { detail } : {}), released_at_ms: clock() };
    records.set(key, rec);
    persist();
    const details = { scope: rec.scope, model_ref: rec.model_ref, set_at_ms: rec.set_at_ms, reason, ...(detail ? { detail } : {}) };
    try { audit?.emit?.({ event: EVENTS.OWNER_PIN_RELEASED, outcome: OUTCOMES.SUCCESS, principal: { source: "plugin" }, details }); } catch {}
    if (typeof notify === "function") {
      try { notify({ reason: "pin_released", release_reason: reason, scope: rec.scope, model_ref: rec.model_ref, set_at_ms: rec.set_at_ms, ...(detail ? { detail } : {}) }); } catch {}
    }
    return rec;
  }

  const releasedView = (rec) => ({ scope: rec.scope, set_at_ms: rec.set_at_ms, reason: rec.reason });
  const blocked = (reason, rec = null) => ({ apply: false, reason, ...(rec ? { released: releasedView(rec) } : {}) });

  /**
   * Decide whether an ELIGIBLE pin scope may apply to this run under its
   * lifetime. Returns null for a sticky pin (no effect). Otherwise
   * { apply, reason?, bindable?, released? }. Never throws.
   */
  function gate(scope, { context = {} } = {}) {
    try {
      if (!scope || effectiveLifetime(scope.lifetime, defaultLifetime) !== "task") return null;
      refresh();
      const now = clock();
      const key = recordKey(scope.scope, scope.setAtMs);
      const facts = { scope: scope.scope, set_at_ms: scope.setAtMs ?? null, model_ref: targetOf(scope) };
      const rec = records.get(key);
      const owner = isOwnerRun(context);
      const run = clean(context?.runId);
      const session = clean(context?.sessionKey);
      if (rec?.state === "released") return blocked("pin_released", rec);
      if (!rec) {
        if (unreadable) {
          if (!owner) return blocked("awaiting_owner_run");
          return blocked("pin_released", release(key, facts, RELEASE_REASONS.TASK_FAILED, "state_unreadable") ?? records.get(key));
        }
        if (Number.isFinite(scope.setAtMs) && now - scope.setAtMs > windowMs) {
          return blocked("pin_released", release(key, facts, RELEASE_REASONS.LAPSED) ?? records.get(key));
        }
        if (!owner || isSubagentSession(session)) return blocked("awaiting_owner_run");
        if (scope.sessionKey && session !== scope.sessionKey) return blocked("awaiting_owner_run");
        return { apply: true, bindable: true };
      }
      // Bound. A binding made by another process: the gateway restarted during the task.
      if (rec.instance !== instanceId) {
        if (!owner) return blocked("bound_to_other_run");
        return blocked("pin_released", release(key, facts, RELEASE_REASONS.TASK_FAILED, "gateway_restart") ?? records.get(key));
      }
      // The covered run again (a fallback attempt, or a hook with no run id):
      // it keeps the pin, and a pending end-of-run release is cancelled.
      // A binding made without a run id adopts the first run id seen in its session.
      if ((run && rec.run_id === run) || !run || (!rec.run_id && (!rec.session_key || rec.session_key === session))) {
        if (rec.last_output || (run && !rec.run_id)) {
          records.set(key, { ...rec, ...(run && !rec.run_id ? { run_id: run } : {}), last_output: null, last_output_at_ms: null });
          persist();
        }
        return { apply: true };
      }
      // A sub-agent run started while the covered run is open inherits the pin.
      if (isSubagentSession(session)) return { apply: true, inherited: true };
      // A new owner run in the covered run's session: that run has ended without
      // a signal Free saw. Release before routing this run.
      if (owner && (!rec.session_key || !session || rec.session_key === session)) {
        const ok = rec.last_output === "ok";
        const reason = ok ? RELEASE_REASONS.TASK_COMPLETE : RELEASE_REASONS.TASK_FAILED;
        const detail = ok ? "ended_without_reply" : rec.last_output === "error" ? "run_error" : "completion_unobserved";
        return blocked("pin_released", release(key, facts, reason, detail) ?? records.get(key));
      }
      return blocked("bound_to_other_run");
    } catch {
      return null;
    }
  }

  /** Record that `scope`'s covered run is this run (the pin tier won for it). */
  function bind(scope, { context = {} } = {}) {
    try {
      const key = recordKey(scope.scope, scope.setAtMs);
      if (records.has(key)) return false;
      records.set(key, { scope: scope.scope, set_at_ms: scope.setAtMs ?? null, model_ref: targetOf(scope), state: "bound",
        run_id: clean(context?.runId), session_key: clean(context?.sessionKey), bound_at_ms: clock(), instance: instanceId,
        last_output: null, last_output_at_ms: null });
      persist();
      return true;
    } catch { return false; }
  }

  const boundRecords = () => [...records.entries()].filter(([, rec]) => rec?.state === "bound");

  /** reply_payload_sending observer: a final reply for the covered run completes the task. */
  function observeReply(event, context) {
    try {
      if (event?.kind !== "final") return;
      refresh();
      const run = clean(event?.runId) || clean(context?.runId);
      const session = clean(event?.sessionKey) || clean(context?.sessionKey);
      for (const [key, rec] of boundRecords()) {
        const match = run && rec.run_id ? rec.run_id === run : Boolean(session) && rec.session_key === session;
        if (match) release(key, rec, RELEASE_REASONS.TASK_COMPLETE);
      }
    } catch {}
  }

  /** llm_output observer: an attempt of the covered run settled (ok or failed). */
  function observeOutput(event, context) {
    try {
      const run = clean(event?.runId) || clean(context?.runId);
      if (!run) return;
      refresh();
      for (const [key, rec] of boundRecords()) {
        if (rec.run_id !== run) continue;
        const stop = clean(event?.lastAssistant?.stopReason);
        records.set(key, { ...rec, last_output: stop && FAILED_STOPS.has(stop) ? "error" : "ok", last_output_at_ms: clock() });
        persist();
      }
    } catch {}
  }

  /**
   * Timer sweep: release a covered run that settled END_GRACE_MS ago with no
   * final reply, and lapse an active task pin that no run took in the window.
   * Reads the pin file through a cache-free reader so the routing hook's
   * one-shot change/rejection signals are not consumed here.
   */
  function sweep() {
    try {
      refresh();
      const now = clock();
      for (const [key, rec] of boundRecords()) {
        if (!rec.last_output || !Number.isFinite(rec.last_output_at_ms) || now - rec.last_output_at_ms < END_GRACE_MS) continue;
        if (rec.last_output === "error") release(key, rec, RELEASE_REASONS.TASK_FAILED, "run_error");
        else release(key, rec, RELEASE_REASONS.TASK_COMPLETE, "ended_without_reply");
      }
      for (const pin of readOwnerPinsSnapshot(cfg, { paths })) {
        if (pin.raw?.active !== true || effectiveLifetime(pin.raw.lifetime, defaultLifetime) !== "task") continue;
        const setAt = pin.raw.set_at_ms;
        if (!Number.isFinite(setAt) || now - setAt <= windowMs || ttlVerdict(pin.raw, now) !== "apply") continue;
        const key = recordKey(pin.scope, setAt);
        if (records.has(key)) continue;
        release(key, { scope: pin.scope, set_at_ms: setAt, model_ref: pin.raw.model_ref ?? pin.raw.family ?? null }, RELEASE_REASONS.LAPSED);
      }
    } catch {}
  }

  return Object.freeze({ gate, bind, observeReply, observeOutput, sweep, defaultLifetime, windowMs, statePath, instanceId,
    _records: records });
}
