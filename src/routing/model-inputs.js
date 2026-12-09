/*
 * ToggleLogic (Free Tier) — model input modalities for the image guard.
 * (c) 2026 Motherboard, Inc. Source-available under the ToggleLogic Free-Tier
 * License (see LICENSE); all rights reserved.
 * PATENT PENDING.
 */

/**
 * The input modalities a model accepts, from model metadata only (never from
 * prompt text). Sources, first answer wins:
 *   1. the host's own model definition (`models.providers.<p>.models[].input`);
 *   2. the public catalog the pricing service already loaded (Models.dev
 *      `modalities.input`), read from memory — no fetch on the routing path.
 * Returns an array of modality tokens, or null when no source describes the
 * model. Unknown is never treated as text-only.
 */
export function createModelInputs({ hostConfig = null, pricing = null } = {}) {
  return (ref) => hostInputs(hostConfig, ref) ?? catalogInputs(pricing, ref);
}

function hostInputs(hostConfig, ref) {
  if (typeof ref !== "string" || !ref.includes("/")) return null;
  const slash = ref.indexOf("/");
  const provider = ref.slice(0, slash), model = ref.slice(slash + 1);
  const models = hostConfig?.models?.providers?.[provider]?.models;
  if (!Array.isArray(models)) return null;
  const entry = models.find((m) => m && m.id === model);
  return modalityList(entry?.input);
}

function catalogInputs(pricing, ref) {
  try { return modalityList(pricing?.inputModalitiesSync?.(ref)); } catch { return null; }
}

function modalityList(value) {
  if (!Array.isArray(value)) return null;
  const list = value.filter((v) => typeof v === "string" && v.trim()).map((v) => v.trim().toLowerCase());
  return list.length ? list : null;
}

/** A model whose known input modalities do not include images. */
export function isTextOnly(inputs) {
  return Array.isArray(inputs) && inputs.length > 0 && !inputs.includes("image");
}
