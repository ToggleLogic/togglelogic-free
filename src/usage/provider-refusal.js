/*
 * ToggleLogic (Free Tier) — provider refusal detection and persisted provider eligibility.
 * (c) 2026 Motherboard, Inc. Source-available under the ToggleLogic Free-Tier
 * License (see LICENSE); all rights reserved.
 * PATENT PENDING.
 */
import fsSync from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

// 2.7.1-rc.2: a provider REFUSAL is an answer about the account, not about the
// request: retrying the same provider cannot succeed until someone acts. Two
// classes:
//   billing — HTTP 402, or the provider's error text says the account's credits,
//             prepayment, quota or billing are exhausted/disabled. This includes a
//             credit-exhausted answer that a host labels as a rate limit (HTTP 429
//             or a "resource exhausted" status with credit/prepayment wording).
//   auth    — HTTP 401, or HTTP 403 that is about the credential (invalid,
//             expired or revoked key; unauthenticated). A 403 about region, plan
//             or model entitlement is NOT an auth refusal.
// A plain rate limit (429, "rate limit", "resource exhausted", "quota exceeded"
// without credit/billing wording) is not a refusal and stays retryable.
export const REFUSAL_CLASSES = Object.freeze({
  payment_required: "billing",
  credits_depleted: "billing",
  billing_disabled: "billing",
  auth_refused: "auth",
});
export const REFUSAL_REASONS = Object.freeze(Object.keys(REFUSAL_CLASSES));
export const PROVIDER_AVAILABLE_REASONS = Object.freeze(["successful_call", "operator_clear"]);
export const refusalClassOf = (reason) => REFUSAL_CLASSES[reason] ?? null;

const BILLING_DISABLED = /\bbilling[ _-]disabled\b|\bbilling (?:is )?not (?:enabled|active)\b|\baccount suspended for billing\b|\bbilling account (?:is )?(?:disabled|closed|suspended)\b/;
const CREDITS_DEPLETED = new RegExp([
  String.raw`\binsufficient_quota\b`,
  String.raw`\bcredit balance (?:is )?too low\b`,
  String.raw`\binsufficient (?:credits?|balance|funds)\b`,
  String.raw`\bcredits? (?:are |is |have been |has been )?(?:depleted|exhausted|used up)\b`,
  String.raw`\bout of credits?\b`,
  String.raw`\b(?:add|purchase|buy) (?:more )?credits\b`,
  String.raw`\btop[ -]?up your (?:credits?|balance|account)\b`,
].join("|"));
const PREPAY = /\bprepay(?:ment)?\b|\bpre[ -]?paid\b/;
const AUTH_WORDING = new RegExp([
  String.raw`\binvalid[ _-](?:x-)?api[ _-]?key\b`,
  String.raw`\bapi[ _-]?key (?:is |was )?(?:not valid|invalid|expired|revoked|disabled|not found)\b`,
  String.raw`\bincorrect api[ _-]?key\b`,
  String.raw`\bunauthenticated\b`,
  String.raw`\bauthentication[_ ](?:error|failed)\b`,
  String.raw`\binvalid (?:authentication|credentials?|bearer token|access token)\b`,
  String.raw`\b(?:access )?token (?:has )?expired\b`,
].join("|"));
// 403 answers that are about where/what, not who: never an auth refusal.
const NOT_AUTH_403 = /\bregion\b|\bcountry\b|\blocation is not supported\b|\bunsupported (?:location|country|region)\b|\bnot entitled\b|\bentitlement\b|\b(?:upgrade|change) your plan\b|\bplan does not (?:include|support)\b|\bdoes not have access to (?:the )?model\b|\bmodel (?:is )?not (?:available|enabled|found)\b/;
// An HTTP status at the start of the text, or after http/status/code/error.
const TEXT_STATUS = /(?:^|\b(?:http|status|status[ _]?code|code|error)\s*[:=]?\s*)(40[123]|429)\b/;

function statusOf(text, status) {
  if (Number.isInteger(status) && status >= 100 && status <= 599) return status;
  const match = TEXT_STATUS.exec(text.trimStart());
  return match ? Number(match[1]) : null;
}

/**
 * Classify a failed model call. `error` is the host's error text (bounded; any
 * other type is ignored, never stringified). `status` is a structured HTTP status
 * when the host provides one. Returns a reason from REFUSAL_REASONS, or null.
 */
export function classifyProviderRefusal(error, { status = null } = {}) {
  const text = typeof error === "string" ? error.slice(0, 16384).toLowerCase() : "";
  const code = statusOf(text, status);
  // Billing wording wins over any status, including a rate-limit status.
  if (BILLING_DISABLED.test(text)) return "billing_disabled";
  // Prepayment wording (a prepaid balance is used up), with or without a status.
  if (PREPAY.test(text) && /\bcredits?\b|\bbalance\b|\brequired\b|\bdepleted\b|\bexhausted\b|\b402\b/.test(text)) return "payment_required";
  if (CREDITS_DEPLETED.test(text)) return "credits_depleted";
  if (code === 402 || /\bpayment[ _-]required\b/.test(text)) return "payment_required";
  if (code === 429) return null;
  if (code === 401) return "auth_refused";
  if (code === 403) return NOT_AUTH_403.test(text) ? null : "auth_refused";
  if (AUTH_WORDING.test(text) && !NOT_AUTH_403.test(text)) return "auth_refused";
  return null;
}

const PROVIDER = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MODEL = /^[^\s]{1,256}$/;
const MAX_MODELS = 16;
export const REFUSAL_STATE_SCHEMA = "togglelogic.provider-refusals.v1";

function sanitizeEntry(value, now) {
  if (!value || typeof value !== "object") return null;
  const { reason, since, cooldownUntil } = value;
  if (!REFUSAL_REASONS.includes(reason) || !Number.isFinite(since) || !Number.isFinite(cooldownUntil) || cooldownUntil <= now) return null;
  const models = Array.isArray(value.models) ? value.models.filter((m) => typeof m === "string" && MODEL.test(m)).slice(0, MAX_MODELS) : [];
  return { reason, refusalClass: refusalClassOf(reason), since, cooldownUntil, models };
}

/**
 * Provider eligibility after a refusal. A refused provider (and the model that
 * was refused) is ineligible until `cooldownUntil`; the state is written to
 * `statePath` (atomic temp file + rename) and read back at creation and whenever
 * the file changes, so a restart or another process (the operator clear command)
 * sees the same state. It clears early when a call to that provider succeeds or
 * an operator clears it.
 */
export function createProviderAvailability({ refusalCooldownMinutes, cooldownMinutes, statePath = null, emit = () => {}, now = () => Date.now(), fs = fsSync, logger = null } = {}) {
  const minutes = Number.isFinite(refusalCooldownMinutes) && refusalCooldownMinutes > 0 ? refusalCooldownMinutes
    : Number.isFinite(cooldownMinutes) && cooldownMinutes > 0 ? cooldownMinutes : 360;
  let states = new Map();
  let seen = null; // stat signature of the file last read or written
  let warned = false;
  const warn = (message) => { if (warned) return; warned = true; try { logger?.warn?.(`togglelogic: provider refusal state ${message}`); } catch {} };

  const signature = () => {
    try { const s = fs.statSync(statePath); return `${s.mtimeMs}:${s.size}:${s.ino}`; }
    catch (error) { return error?.code === "ENOENT" ? "absent" : null; }
  };
  function reload(force = false) {
    if (!statePath) return;
    const sig = signature();
    if (!force && sig === seen) return;
    seen = sig;
    if (sig === "absent") {
      const at = now();
      for (const [provider, entry] of states) if (entry.cooldownUntil > at) { try { emit("provider_available", { provider, reason: "operator_clear" }); } catch {} }
      states = new Map(); return;
    }
    if (sig === null) return;
    try {
      const doc = JSON.parse(fs.readFileSync(statePath, "utf8"));
      const next = new Map();
      const at = now();
      for (const [provider, value] of Object.entries(doc?.providers ?? {})) {
        const entry = PROVIDER.test(provider) ? sanitizeEntry(value, at) : null;
        if (entry) next.set(provider, entry);
      }
      // Another process (the operator clear command) removed a provider that was
      // still inside its cooldown here: it is eligible again; say so once.
      for (const [provider, entry] of states) {
        if (!next.has(provider) && entry.cooldownUntil > at) { try { emit("provider_available", { provider, reason: "operator_clear" }); } catch {} }
      }
      states = next;
    } catch (error) { warn(`could not be read (${error?.code || "invalid JSON"}); keeping the state in memory`); }
  }
  function persist() {
    if (!statePath) return;
    const at = now();
    const providers = {};
    for (const [provider, entry] of states) {
      if (entry.cooldownUntil > at) providers[provider] = { reason: entry.reason, refusalClass: entry.refusalClass, since: entry.since, cooldownUntil: entry.cooldownUntil, models: entry.models };
    }
    const dir = path.dirname(statePath);
    const temp = path.join(dir, `.${path.basename(statePath)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`);
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(temp, `${JSON.stringify({ schema: REFUSAL_STATE_SCHEMA, providers })}\n`, { mode: 0o600 });
      fs.renameSync(temp, statePath);
      seen = signature();
    } catch (error) {
      try { fs.rmSync(temp, { force: true }); } catch {}
      warn(`could not be written (${error?.code || "error"}); refusals are kept in memory only until the next restart`);
    }
  }

  const active = (provider) => { const entry = states.get(provider); return entry && entry.cooldownUntil > now() ? entry : null; };
  function unavailable(provider) {
    if (typeof provider !== "string" || !provider) return false;
    reload();
    return Boolean(active(provider));
  }
  function state(provider) { reload(); const entry = active(provider); return entry ? { provider, ...entry, models: [...entry.models] } : null; }
  function refused() {
    reload();
    return [...states.keys()].map((provider) => state(provider)).filter(Boolean).sort((a, b) => a.provider.localeCompare(b.provider));
  }

  function refuse(provider, model, reason, correlation = {}) {
    reload();
    const current = active(provider);
    if (current) {
      // A further refusal inside the cooldown is fresh evidence: the cooldown
      // runs from the latest refusal. No second event (one per refusal episode).
      let changed = false;
      const until = now() + minutes * 60_000;
      if (until > current.cooldownUntil) { current.cooldownUntil = until; changed = true; }
      if (model && !current.models.includes(model) && current.models.length < MAX_MODELS) { current.models.push(model); changed = true; }
      if (changed) persist();
      return false;
    }
    const since = now(), cooldownUntil = since + minutes * 60_000;
    states.set(provider, { reason, refusalClass: refusalClassOf(reason), since, cooldownUntil, models: model ? [model] : [] });
    persist();
    emit("provider_unavailable", { provider, reason, refusalClass: refusalClassOf(reason), ...(model ? { model } : {}), since, cooldownUntil, ...correlation });
    return true;
  }

  function clear(provider, { reason = "operator_clear", correlation = {} } = {}) {
    reload(true);
    if (!active(provider)) { if (states.delete(provider)) persist(); return false; }
    states.delete(provider);
    persist();
    emit("provider_available", { provider, reason, ...correlation });
    return true;
  }

  function observe(event, correlation = {}) {
    const provider = event?.provider;
    if (typeof provider !== "string" || !PROVIDER.test(provider)) return;
    const assistant = event.lastAssistant;
    // Validate attribution: snapshots may contain a prior assistant on preflight failure.
    if (!assistant || assistant.role !== "assistant" || assistant.provider !== provider || assistant.model !== event.model) return;
    const model = typeof event.model === "string" && MODEL.test(event.model) ? event.model : null;
    if (assistant.stopReason === "error") {
      const status = [assistant.status, assistant.httpStatus, assistant.errorStatus].find((value) => Number.isInteger(value)) ?? null;
      const reason = classifyProviderRefusal(assistant.errorMessage, { status });
      if (reason) refuse(provider, model, reason, correlation);
    } else if (["stop", "toolUse"].includes(assistant.stopReason)) {
      reload();
      // A successful call to a refused provider proves it eligible again.
      if (active(provider)) clear(provider, { reason: "successful_call", correlation: { ...(model ? { model } : {}), ...correlation } });
    }
  }

  reload(true);
  return { observe, unavailable, state, refused, refuse, clear, statePath, cooldownMinutes: minutes };
}

export function hostFallbacks(hostConfig, agentId) {
  const entry = hostConfig?.agents?.list?.find((a) => a.id === agentId);
  const models = entry?.model?.fallbacks ?? hostConfig?.agents?.defaults?.model?.fallbacks ?? [];
  return Array.isArray(models) ? models.filter((ref) => typeof ref === "string" && /^[^/\s]+\/[^\s]+$/.test(ref)) : [];
}
