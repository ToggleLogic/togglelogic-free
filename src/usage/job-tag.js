/*
 * ToggleLogic (Free Tier) — optional session/job tag for cost rows and routing records.
 * (c) 2026 Motherboard, Inc. Source-available under the ToggleLogic Free-Tier
 * License (see LICENSE); all rights reserved.
 * PATENT PENDING.
 */

// 2.7.0-rc.1: each `kind:"call"` cost row and each routing record may carry
//   sessionKind — "main" | "subagent" | "cron" | "other"
//   jobLabel    — a cron job's name (else its job id), or the agent id; at most 64 chars
// read from the host's hook context only, and only when the host supplies it
// (feature-detected; a host that supplies nothing gets neither key). Never read:
// the prompt or any message text, sender/chat/account identifiers, or the
// session key itself. The session key's SHAPE is read (an agent-scoped key with a
// `subagent:` or `cron:` segment), and its job segment can serve as the job id.

export const SESSION_KINDS = Object.freeze(["main", "subagent", "cron", "other"]);
export const JOB_LABEL_MAX = 64;

const clean = (value) => typeof value === "string" && value.trim() ? value.trim() : null;

// `agent:<agentId>:<rest>` → { agentId, rest }; any other key → { agentId: null, rest }.
function parseSessionKey(key) {
  if (!key) return null;
  const m = /^agent:([^:]+):(.+)$/i.exec(key);
  return m ? { agentId: m[1], rest: m[2] } : { agentId: null, rest: key };
}

// A label is a short configured name, never free text or a person: control
// characters are removed, whitespace collapsed, and a value that looks like an
// address, a session key or a bare numeric account id is dropped.
export function cleanJobLabel(value) {
  if (typeof value !== "string") return null;
  let label = value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (!label) return null;
  if (label.includes("@")) return null;
  if (/^agent:/i.test(label) || /(^|:)(subagent|cron):/i.test(label)) return null;
  if (/^\+?\d{6,}$/.test(label)) return null;
  if (label.length > JOB_LABEL_MAX) label = label.slice(0, JOB_LABEL_MAX).trimEnd();
  return label || null;
}

export function sessionKindOf(context, event) {
  const parsed = parseSessionKey(clean(context?.sessionKey) || clean(event?.sessionKey));
  const rest = parsed?.rest?.toLowerCase() ?? "";
  if (/(^|:)subagent:/.test(rest)) return "subagent";
  const trigger = clean(context?.trigger)?.toLowerCase() ?? null;
  if (trigger === "cron" || rest.startsWith("cron:")) return "cron";
  if (trigger === "user") return "main";
  if (trigger) return "other";
  // No trigger: an agent-scoped session key that is neither a sub-agent nor a
  // scheduled run is the agent's own (main) session.
  if (parsed?.agentId) return "main";
  return null;
}

export function jobLabelOf(context, event, kind = sessionKindOf(context, event)) {
  const parsed = parseSessionKey(clean(context?.sessionKey) || clean(event?.sessionKey));
  if (kind === "cron") {
    const segment = /^cron:([^:]+)/i.exec(parsed?.rest ?? "");
    const label = cleanJobLabel(context?.jobName) || cleanJobLabel(context?.jobId) || cleanJobLabel(segment?.[1] ?? null);
    if (label) return label;
  }
  return cleanJobLabel(context?.agentId) || cleanJobLabel(parsed?.agentId ?? null);
}

/** `{ sessionKind?, jobLabel? }` — only the keys the host context supports. */
export function jobTag(context, event = null) {
  try {
    const sessionKind = sessionKindOf(context, event);
    const jobLabel = jobLabelOf(context, event, sessionKind);
    return { ...(sessionKind ? { sessionKind } : {}), ...(jobLabel ? { jobLabel } : {}) };
  } catch {
    return {};
  }
}
