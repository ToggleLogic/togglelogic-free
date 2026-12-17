/*
 * ToggleLogic (Free Tier) — replay recorded routing decisions against a policy.
 * (c) 2026 Motherboard, Inc. Source-available under the ToggleLogic Free-Tier
 * License (see LICENSE); all rights reserved.
 * PATENT PENDING.
 */

/**
 * Re-runs routing-log records (jsonl, one Decision per line) through the
 * decision core and reports where the result differs.
 *
 * A record is replayable only when its outcome depends on nothing but the
 * logged inputs and the policy. Records that depended on state the log does
 * not carry are counted, by reason, and never guessed at:
 *   owner_override                       owner (all-tasks) state at the time
 *   task_pin                             task-pin state is not reconstructed (§4.5)
 *   owner_pin_yielded_fallback           owner pin + the run's earlier attempt
 *   image_guard_text_only                the turn's attachments + model metadata
 *   work_class_/intelligence_skipped_*   the floor or seam + the run's credentials/model source
 *   intelligence, intelligence_shadow, pin   the licensed seam
 *   provider_unavailable, fallback_unresolved  provider availability then
 *   fallback                             an error during dispatch
 * task_label_not_logged: the policy routes on a host task label and the record
 * does not carry one (a default-route or no-match record), so the result
 * under this policy cannot be known.
 * user_selection and request_selection replay with the precedence source taken
 * from the logged reason (the log has no separate source field); they prove the
 * policy still honors that precedence.
 *
 * The replay core runs with no seam, no availability, no owner override and no
 * audit sink, so it reads no live state and writes nothing.
 */
import { createDecisionCore, policyDigestOf } from "./decide.js";
import { configuredModels, resolveLineage } from "../routing/lineage-resolver.js";
import { isOutcomeLine } from "../routing/outcomes.js";

export const NOT_REPLAYABLE = Object.freeze({
  owner_override: "owner override state is not in the log",
  task_pin: "task-pin state is not reconstructed by replay",
  intelligence: "depends on the licensed seam",
  intelligence_shadow: "depends on the licensed seam",
  pin: "depends on the licensed seam",
  provider_unavailable: "provider availability is not in the log",
  fallback_unresolved: "provider availability is not in the log",
  fallback: "dispatch error at the time",
  work_class: "depends on the capability floor (seam/availability) not in the log",
  work_class_floor_unmet: "depends on the capability floor (seam/availability) not in the log",
  integration_route_hint: "depends on an integration route hint not carried in the log",
  integration_route_hint_unusable: "depends on an integration route hint not carried in the log",
  owner_pin_yielded_fallback: "owner pin and host fallback state are not in the log",
  image_guard_text_only: "the turn's attachments and model metadata are not in the log",
  work_class_skipped_auth_profile: "depends on the capability floor and the run's credentials, not in the log",
  work_class_skipped_explicit_model: "depends on the capability floor and the run's model source, not in the log",
  intelligence_skipped_auth_profile: "depends on the licensed seam and the run's credentials",
  intelligence_skipped_explicit_model: "depends on the licensed seam and the run's model source",
});

// The host's requested selection, built exactly as the OpenClaw adapter builds
// it (provider "openrouter" + model "anthropic/x" is "openrouter/anthropic/x").
function selection(provider, model) {
  const clean = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);
  const p = clean(provider); const m = clean(model);
  if (!m) return p ? { provider: p, model: null, ref: p } : null;
  if (!p && m.includes("/")) return { provider: m.slice(0, m.indexOf("/")), model: m.slice(m.indexOf("/") + 1), ref: m };
  return { provider: p, model: m, ref: p ? `${p}/${m}` : m };
}

// The routing record's selection, compared as the logged pair so no ref is
// reconstructed (a model id may itself contain "/").
const selected = (provider, model) => ({ provider: provider ?? null, model: model ?? null });
const same = (a, b) => a.provider === b.provider && a.model === b.model;
const show = (s) => (s.model?.includes("/") || !s.provider ? s.model : s.model ? `${s.provider}/${s.model}` : s.provider);

// Records since 2.3.0 log the host task label as pins.labelSeen (null when the
// turn had none), so the label is known for them either way.
const labelLogged = (record) => Boolean(record.pins && typeof record.pins === "object" && "labelSeen" in record.pins);

// The host task label, when the log carries it: pins.labelSeen, else a
// configured route's matched key other than "default". On an older record a miss
// that fell to the default route, or matched nothing, does not log the label.
function loggedLabel(record) {
  if (labelLogged(record)) return typeof record.pins.labelSeen === "string" && record.pins.labelSeen ? record.pins.labelSeen : null;
  const key = record.selectionDetails?.matchedKey;
  return record.selectionReason === "configured" && typeof key === "string" && key !== "default" ? key : null;
}

function labelMatters(policy) {
  return (policy.mode === "configured" && Object.keys(policy.configuredRoutes ?? {}).some((key) => key !== "default")) ||
    Object.keys(policy.workClasses ?? {}).length > 0;
}

function requestFromRecord(record) {
  const sel = selection(record.requestedProvider, record.requestedModel);
  const requestedRef = sel?.ref ?? null;
  const source = record.selectionReason === "user_selection" ? "user"
    : record.selectionReason === "request_selection" ? "request"
      : requestedRef ? (record.modelOverrideSource === "auto" ? "auto" : "default") : "none";
  const label = loggedLabel(record);
  return {
    requestId: record.requestId ?? null,
    agent: null,
    defaultRef: record.selectionDetails?.host_default ?? requestedRef,
    requested: { ref: requestedRef, provider: sel?.provider ?? null, model: sel?.model ?? null, source },
    candidates: [],
    fallbacks: [],
    host: { event: {}, context: label ? { taskType: label } : {} },
  };
}

export async function replayRecords(lines, policy, { version = null, hostConfig = null } = {}) {
  // Owner override reads live state files; replay never does.
  const replayPolicy = { ...policy, ownerOverride: { ...(policy.ownerOverride ?? {}), enabled: false } };
  // With a host config, `family:` routes resolve over its allowlist in configured
  // order, as the live hook does; without one they stay unresolved.
  const familyResolver = hostConfig ? (family, agentId) => resolveLineage({ lineage: family, allowedModels: configuredModels(hostConfig, agentId), catalog: [] }) : null;
  const core = createDecisionCore({ policy: replayPolicy, services: { seam: { status: () => "absent", classify: async () => null }, familyResolver }, version });
  const report = { policyDigest: policyDigestOf(policy), total: 0, outcomeLines: 0, replayed: 0, matched: 0, unparseable: 0, notReplayable: {}, differences: [] };
  for (const line of lines) {
    if (!line.trim()) continue;
    let record;
    try { record = JSON.parse(line); } catch { report.total++; report.unparseable++; continue; }
    // 2.4.0-rc.5: a routing_outcome line settles a record already in the log; it
    // is not a decision and is counted apart from them.
    if (isOutcomeLine(record)) { report.outcomeLines++; continue; }
    report.total++;
    if (!record || typeof record.selectionReason !== "string") { report.unparseable++; continue; }
    const skip = NOT_REPLAYABLE[record.selectionReason] ? record.selectionReason
      : labelMatters(policy) && !labelLogged(record) && !loggedLabel(record) && record.selectionReason !== "user_selection" && record.selectionReason !== "request_selection" ? "task_label_not_logged" : null;
    if (skip) { report.notReplayable[skip] = (report.notReplayable[skip] ?? 0) + 1; continue; }
    const decision = { requestId: record.requestId ?? null, selectedModel: null, selectedProvider: null, selectionReason: "passthrough", selectionDetails: {}, mode: null };
    await core.decide(requestFromRecord(record), { decision });
    report.replayed++;
    const was = selected(record.selectedProvider, record.selectedModel);
    const now = selected(decision.selectedProvider, decision.selectedModel);
    if (record.selectionReason === decision.selectionReason && same(was, now)) report.matched++;
    else report.differences.push({ requestId: record.requestId ?? null, timestamp: record.timestamp ?? null,
      recorded: { reason: record.selectionReason, model: show(was) }, replayed: { reason: decision.selectionReason, model: show(now) } });
  }
  return report;
}
