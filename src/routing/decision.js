/*
 * ToggleLogic (Free Tier) — model-routing plugin for OpenClaw.
 * (c) 2026 Motherboard, Inc. Source-available under the ToggleLogic Free-Tier
 * License (see LICENSE); all rights reserved.
 * PATENT PENDING. The benchmark Intelligence engine + Toggle Registry are NOT
 * in this package.
 */

/**
 * Decision data structure.
 *
 * One Decision object per before_model_resolve invocation. Serialized as
 * one line of JSON in the routing log (jsonl format) for grep/jq use and
 * eventual ingestion by togglelogic-tail / togglelogic-status CLI tools
 * (v0.3.x backlog).
 *
 * Schema (alpha.1 — fields may extend in alpha.2+, never remove):
 *   requestId          — opaque correlation id, monotonically increasing
 *   timestamp          — ISO8601 of decision start
 *   pluginVersion      — e.g. "0.3.0-alpha.1"
 *   requestedModel     — OpenClaw's selected model before ToggleLogic routing, when supplied
 *   requestedProvider  — OpenClaw's selected provider before ToggleLogic routing, when supplied
 *   modelOverrideSource — "user" | "auto" | null; provenance for the requested model
 *   capabilityNeeds    — derived heuristically from event (e.g. ["vision"])
 *   selectedModel      — model emitted as override, or null
 *   selectedProvider   — provider emitted as override, or null
 *   selectionReason    — "passthrough" | "configured" | "intelligence" | "pin" | "fallback"
 *                        ("pin" added in v0.4.0-beta — substrate 4.2 owner-defined skill pins.
 *                         Set when a pin matches AND its model resolves; details.pin_matched
 *                         carries the pin name and details.pin_resolution = "honored". When
 *                         a pin matches but its model fails reachability checks, the request
 *                         falls through to "intelligence" with details.pin_resolution =
 *                         "failover_*" so the operator can see the pin couldn't fire.)
 *   selectionDetails   — free-form object for reason-specific context
 *   ownerPinSkipped    — (2.4.1-rc.2) present only when an applicable owner pin was
 *                        not applied because the run is scheduled (trigger "cron"):
 *                        { reason: "owner_pin_skipped_scheduled_run", trigger, pins: [{ scope, pinned_ref }] }
 *   pinReleasedPrior   — (2.5.0) present only when a task-lifetime owner pin was released
 *                        (its task completed or failed, or it lapsed) and this turn
 *                        routed as if no pin existed:
 *                        { note: "pin_released_prior", pins: [{ scope, set_at_ms, reason }] }
 *   ownerPinYielded    — (2.5.0-rc.2) present only on a host fallback attempt of a run whose
 *                        earlier attempt took an owner pin: the pin was not applied again and
 *                        the host's candidate ran (selectionReason "owner_pin_yielded_fallback"):
 *                        { reason: "owner_pin_yielded_fallback", scope, failed_pinned_ref, host_candidate }
 *   sessionKind        — (2.7.0-rc.1) optional: "main" | "subagent" | "cron" | "other",
 *                        from the host hook context when it supplies one (src/usage/job-tag.js)
 *   jobLabel           — (2.7.0-rc.1) optional: cron job name (else job id) or agent id, ≤ 64 chars
 *   mode               — effective mode after resolution (NOT configured mode)
 *   durationMs         — total time in interceptor (filled by finalize)
 */

import { jobTag } from "../usage/job-tag.js";

let counter = 0;

export function newDecision({ event, hookContext, mode, version }) {
  return {
    requestId: generateRequestId(),
    timestamp: new Date().toISOString(),
    pluginVersion: version,
    ownerPid: process.pid,
    requestedModel: normalizeOptionalString(event?.requestedModel ?? hookContext?.modelId),
    requestedProvider: normalizeOptionalString(
      event?.requestedProvider ?? hookContext?.modelProviderId
    ),
    modelOverrideSource: normalizeOptionalString(
      event?.modelOverrideSource ?? hookContext?.modelOverrideSource
    ),
    capabilityNeeds: deriveCapabilityNeeds(event),
    selectedModel: null,
    selectedProvider: null,
    selectionReason: "passthrough",
    selectionDetails: {},
    ...jobTag(hookContext, event),
    mode,
    durationMs: 0,
    _startedAt: Date.now(),
  };
}

export function finalizeDecision(decision) {
  decision.durationMs = Date.now() - decision._startedAt;
  delete decision._startedAt;
  return decision;
}

function normalizeOptionalString(value) {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : null;
}

function deriveCapabilityNeeds(event) {
  const needs = [];
  if (event?.attachments) {
    needs.push("attachments");
    const list = Array.isArray(event.attachments)
      ? event.attachments
      : [event.attachments];
    if (list.some(isImageAttachment)) needs.push("vision");
  }
  return needs;
}

// An image attachment: the host's attachment kind "image" (OpenClaw's
// before_model_resolve shape, where mimeType is optional) or an image/* mime type.
export function isImageAttachment(att) {
  if (!att || typeof att !== "object") return false;
  const kind = String(att.kind ?? att.type ?? "").toLowerCase();
  if (kind === "image") return true;
  const mime = String(
    att.mimeType ?? att.mime ?? att.contentType ?? ""
  ).toLowerCase();
  return mime.startsWith("image/");
}

// Whether this turn carries at least one image attachment.
export function hasImageAttachment(event) {
  if (!event?.attachments) return false;
  const list = Array.isArray(event.attachments) ? event.attachments : [event.attachments];
  return list.some(isImageAttachment);
}

function generateRequestId() {
  counter = (counter + 1) & 0xffffffff;
  return `tl-${Date.now().toString(36)}-${counter.toString(36)}`;
}
