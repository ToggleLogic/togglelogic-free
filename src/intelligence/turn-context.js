/*
 * ToggleLogic (Free Tier) — per-turn context passed across the intelligence seam.
 * (c) 2026 Motherboard, Inc. Source-available under the ToggleLogic Free-Tier
 * License (see LICENSE); all rights reserved.
 * PATENT PENDING.
 */

/**
 * Seam ABI 1.1 (Free 2.7.1). Two optional, read-only fields the seam passes to
 * the licensed layer with each turn. Both come from structured host data only:
 * the host event's attachment list and the host's model configuration. Prompt
 * text is never inspected. A layer that does not know these fields ignores them
 * (they are new names; nothing that existed before changes).
 *
 *   turnInput          { modalities: ["text", "image", ...], source }
 *                      Derived from the host event. "unknown" only when the host
 *                      gave nothing (no prompt string and no attachment list).
 *   hostAllowedModels  { source, refs: [...], models: { <ref>: metadata } }
 *                      The models the host will accept for this run: the run's
 *                      agent allow-list, else the default allow-list, else every
 *                      model the host's configured providers declare. Metadata is
 *                      copied from the host's own model definition (input
 *                      modalities, reasoning, output and context limits) when it
 *                      declares them.
 */

export const TURN_INPUT_MODALITIES = Object.freeze(["text", "image", "audio", "video", "file"]);

const KIND_TO_MODALITY = Object.freeze({ image: "image", audio: "audio", video: "video", file: "file", document: "file" });

/** The modality one host attachment adds to a turn. Unrecognized → "file". */
export function attachmentModality(attachment) {
  if (!attachment || typeof attachment !== "object") return "file";
  const kind = String(attachment.kind ?? attachment.type ?? "").trim().toLowerCase();
  if (KIND_TO_MODALITY[kind]) return KIND_TO_MODALITY[kind];
  const mime = String(attachment.mimeType ?? attachment.mime ?? attachment.contentType ?? "").trim().toLowerCase();
  for (const prefix of ["image", "audio", "video"]) {
    if (mime.startsWith(`${prefix}/`)) return prefix;
  }
  return "file";
}

/**
 * The turn's input modalities from the host event. A host that sends the
 * prompt and no attachment list sent a text-only turn (hosts omit the list
 * when a turn has no attachments). With neither, the input is "unknown".
 */
export function deriveTurnInput(event) {
  const raw = event?.attachments;
  const hasPrompt = typeof event?.prompt === "string" && event.prompt.length > 0;
  if (raw === undefined || raw === null) {
    return hasPrompt
      ? Object.freeze({ modalities: Object.freeze(["text"]), source: "host_event" })
      : Object.freeze({ modalities: Object.freeze(["unknown"]), source: "none" });
  }
  const list = Array.isArray(raw) ? raw : [raw];
  const set = new Set(hasPrompt || list.length === 0 ? ["text"] : []);
  for (const att of list) set.add(attachmentModality(att));
  if (set.size === 0) set.add("unknown");
  return Object.freeze({ modalities: Object.freeze([...set]), source: "host_event" });
}

function modelMap(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? Object.keys(value).filter((k) => typeof k === "string" && k.trim()) : [];
}

function agentEntry(cfg, agentId) {
  if (typeof agentId !== "string" || !agentId) return null;
  const list = cfg?.agents?.list;
  if (!Array.isArray(list)) return null;
  return list.find((a) => a && typeof a === "object" && a.id === agentId) ?? null;
}

function hostModelMetadata(cfg) {
  const out = new Map();
  for (const [provider, value] of Object.entries(cfg?.models?.providers || {})) {
    if (!Array.isArray(value?.models)) continue;
    for (const m of value.models) {
      if (!m || typeof m.id !== "string" || !m.id) continue;
      const meta = {};
      if (Array.isArray(m.input)) meta.input = Object.freeze(m.input.filter((t) => typeof t === "string").map((t) => t.toLowerCase()));
      if (typeof m.reasoning === "boolean") meta.reasoning = m.reasoning;
      if (Number.isFinite(m.maxTokens)) meta.maxTokens = m.maxTokens;
      if (Number.isFinite(m.contextWindow)) meta.contextWindow = m.contextWindow;
      out.set(`${provider}/${m.id}`, Object.freeze(meta));
    }
  }
  return out;
}

/**
 * Build a lookup that answers the host's allowed-model list for a run's agent.
 * Computed once from the host configuration; each answer is a frozen object.
 */
export function createHostAllowedModels(cfg) {
  const metadata = hostModelMetadata(cfg);
  const defaults = modelMap(cfg?.agents?.defaults?.models);
  const cache = new Map();
  function build(refs, source) {
    const models = {};
    for (const ref of refs) if (metadata.has(ref)) models[ref] = metadata.get(ref);
    return Object.freeze({ source, refs: Object.freeze([...refs]), models: Object.freeze(models) });
  }
  const fallback = defaults.length > 0 ? build(defaults, "defaults")
    : metadata.size > 0 ? build([...metadata.keys()], "providers")
      : null;
  return function forAgent(agentId) {
    const key = typeof agentId === "string" ? agentId : "";
    if (cache.has(key)) return cache.get(key);
    const own = modelMap(agentEntry(cfg, agentId)?.models);
    const answer = own.length > 0 ? build(own, "agent") : fallback;
    cache.set(key, answer);
    return answer;
  };
}
