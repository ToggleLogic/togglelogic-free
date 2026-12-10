/*
 * ToggleLogic (Free Tier) — generic configured-model lineage resolution.
 * (c) 2026 Motherboard, Inc. Source-available under the ToggleLogic Free-Tier
 * License (see LICENSE); all rights reserved.
 * PATENT PENDING.
 */

const BEDROCK_PROVIDERS = new Set(["amazon-bedrock", "bedrock"]);
const BEDROCK_PROFILE_PREFIX = /^(?:global|us|us-gov|eu|apac|jp|au|ca)\.(?=[a-z][a-z0-9_-]*\.[a-z])/i;

export function deriveLineage(resolvedRef) {
  if (typeof resolvedRef !== "string" || resolvedRef.length > 512 ||
      !/^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._/@:+-]*$/i.test(resolvedRef)) {
    return { lineage: null, lineageReason: "invalid-qualified-reference" };
  }
  const split = resolvedRef.indexOf("/");
  const provider = resolvedRef.slice(0, split);
  // A delimited moving alias at the end (`-latest`, `@latest`) names whichever
  // release the provider serves today, so it belongs to the lineage of the model
  // it follows: google/gemini-flash-latest -> google/gemini-flash.
  let model = resolvedRef.slice(split + 1).replace(/[-_@:]latest$/i, "");
  // Amazon Bedrock sells one model under several inference profiles whose ids
  // add a geography prefix (global.amazon.ergo-1.0, us.amazon.ergo-1.0). The
  // profile changes where and at what rate the call runs, not the model, so the
  // prefix is not part of the lineage. Price keys keep the full id.
  if (BEDROCK_PROVIDERS.has(provider.toLowerCase())) model = model.replace(BEDROCK_PROFILE_PREFIX, "");
  // Remove explicitly delimited numeric/version/date components anywhere in
  // the model name. Dots belong to the numeric group, never delimit it:
  // attached qwen2.5 and size labels such as 7b remain literal.
  const base = model.replace(/[-_@:](?:v?\d+(?:\.\d+)*)(?=$|[-_@:])/gi, "");
  if (!/[a-z]/i.test(base) || /^v?\d+(?:[._:]\d+)*$/i.test(base) || base.endsWith("/")) {
    return { lineage: null, lineageReason: "no-model-stem" };
  }
  return { lineage: `${provider}/${base}`, lineageReason: null };
}

