/*
 * ToggleLogic (Free Tier) — engine provider guard.
 * (c) 2026 Motherboard, Inc. Source-available under the ToggleLogic Free-Tier
 * License (see LICENSE); all rights reserved.
 * PATENT PENDING.
 */

/**
 * Free 2.7.0-rc.2. A work class or an engine (Intelligence) choice never
 * switches a run to a provider its credentials cannot use, and never overrides a
 * model chosen explicitly for the run.
 *
 *   explicit model   the run carries a model chosen for it (a job, session or
 *                    request selection the host marks explicit). The choice is
 *                    not applied: `<kind>_skipped_explicit_model`.
 *   credential bound the run's credentials are bound to one provider and the
 *                    choice is another provider. The choice is ineligible:
 *                    `<kind>_skipped_auth_profile`.
 *
 * A run's credentials are bound when:
 *   - the host names the run's auth profile in the hook context and does not
 *     mark it automatic, or the session entry holds an auth profile the user
 *     locked (source "user" / "user-link"); the profile's provider comes from
 *     the host's auth profile config, else the "<provider>:<name>" id; or
 *   - the run is scheduled (host trigger "cron"). A scheduled job may hold its
 *     own recorded inference account, which the hook context does not show,
 *     so its credentials are taken as bound to the provider of the model the
 *     run would use. This is the same reason owner pins skip scheduled runs.
 * A choice on the same provider is unaffected.
 *
 * Pure: no I/O. The skipped choice is kept in selectionDetails.
 */

export const GUARDED_REASONS = Object.freeze({ work_class: "work_class", intelligence: "intelligence", pin: "intelligence" });
export const SKIPPED_EXPLICIT_MODEL = Object.freeze({ work_class: "work_class_skipped_explicit_model", intelligence: "intelligence_skipped_explicit_model" });
export const SKIPPED_AUTH_PROFILE = Object.freeze({ work_class: "work_class_skipped_auth_profile", intelligence: "intelligence_skipped_auth_profile" });
export const PROVIDER_GUARD_SKIP_REASONS = Object.freeze([...Object.values(SKIPPED_EXPLICIT_MODEL), ...Object.values(SKIPPED_AUTH_PROFILE)]);

const clean = (value) => typeof value === "string" && value.trim() ? value.trim() : null;
const lower = (value) => clean(value)?.toLowerCase() ?? null;
const providerOfRef = (ref) => { const r = clean(ref); return r && r.includes("/") ? r.slice(0, r.indexOf("/")) : null; };
const LOCKED_SOURCES = new Set(["user", "user-link"]);

/** Provider of an auth profile id: the host's auth profile config, else the id's "<provider>:" prefix. */
export function authProfileProvider(profileId, hostConfig = null) {
  const id = clean(profileId);
  if (!id) return null;
  const configured = clean(hostConfig?.auth?.profiles?.[id]?.provider);
  if (configured) return configured;
  const colon = id.indexOf(":");
  return colon > 0 ? id.slice(0, colon) : null;
}

/**
 * The run's credential binding from what the host supplies, or null.
 * `context` is the hook context; `sessionEntry` the host session entry (or null).
 * Returns { provider, basis, profileId? }; basis is "hook_context" |
 * "session_auth_profile" | "scheduled_run". For "scheduled_run" the provider is
 * null here: the decision core fills it with the provider the run would use.
 */
export function runCredentialBinding({ context = null, sessionEntry = null, hostConfig = null } = {}) {
  const ctxProfile = clean(context?.authProfileId);
  if (ctxProfile && lower(context?.authProfileIdSource) !== "auto") {
    const provider = authProfileProvider(ctxProfile, hostConfig);
    if (provider) return { provider, basis: "hook_context", profileId: ctxProfile };
  }
  const entryProfile = clean(sessionEntry?.authProfileOverride);
  if (entryProfile && LOCKED_SOURCES.has(lower(sessionEntry?.authProfileOverrideSource))) {
    const provider = authProfileProvider(entryProfile, hostConfig);
    if (provider) return { provider, basis: "session_auth_profile", profileId: entryProfile };
  }
  if (lower(context?.trigger) === "cron") return { provider: null, basis: "scheduled_run" };
  return null;
}

/**
 * Apply the guard to a mode-dispatch result. Returns null when the result
 * stands, else the replacement result (no override, the requested model kept).
 *   result     { override, selectedModel, selectedProvider, selectionReason, selectionDetails }
 *   requested  { ref, provider, model, source, explicit? } — the host's model for the run
 *   defaultRef the host default model for the run (used when nothing is requested)
 *   binding    runCredentialBinding(...) or null
 */
export function guardEngineChoice({ result, requested = null, defaultRef = null, binding = null } = {}) {
  const kind = GUARDED_REASONS[result?.selectionReason];
  if (!kind) return null;
  const model = clean(result.selectedModel);
  const candidateProvider = clean(result.selectedProvider) ?? providerOfRef(model);
  if (!model && !candidateProvider) return null;
  const candidate = model && candidateProvider && !model.includes("/") ? `${candidateProvider}/${model}` : model;
  const keptRef = clean(requested?.ref) ?? clean(defaultRef);
  const keptProvider = clean(requested?.provider) ?? providerOfRef(keptRef);
  const skipped = { reason: result.selectionReason, candidate: candidate ?? candidateProvider,
    ...(result.selectionDetails && Object.keys(result.selectionDetails).length ? { details: result.selectionDetails } : {}) };
  const keep = (selectionReason, details) => ({
    override: Object.freeze({}),
    selectedModel: keptRef,
    selectedProvider: keptProvider,
    selectionReason,
    selectionDetails: { matched_rule: selectionReason, kept: keptRef, skipped, ...details },
  });
  if (requested?.explicit === true || requested?.source === "user" || requested?.source === "request") {
    return keep(SKIPPED_EXPLICIT_MODEL[kind], { requestedSource: requested.explicit === true ? "explicit" : requested.source });
  }
  if (!binding) return null;
  const bound = clean(binding.provider) ?? keptProvider;
  if (!bound || !candidateProvider || lower(bound) === lower(candidateProvider)) return null;
  return keep(SKIPPED_AUTH_PROFILE[kind], { boundProvider: bound, bindingBasis: binding.basis, ...(binding.profileId ? { authProfile: binding.profileId } : {}) });
}
