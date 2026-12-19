/*
 * ToggleLogic (Free Tier) — the intelligence SEAM.
 * (c) 2026 Motherboard, Inc. Source-available under the ToggleLogic Free-Tier
 * License (see LICENSE). PATENT PENDING.
 *
 * The interface boundary between this free plugin and an OPTIONAL,
 * separately-licensed ToggleLogic Intelligence layer. This file MUST NOT import
 * directly from the licensed layer — only ./adapter.js does, and it is loaded
 * LAZILY via dynamic import, only after detection succeeds. A user with the
 * plugin alone never loads adapter.js, never imports the licensed layer, and
 * classify() always returns null (passthrough). No benchmark engine or registry
 * ships in this package.
 *
 * State: 'detecting' -> detect() -> 'available' (adapter loaded) | 'absent';
 *        'disabled' when intelligence.enabled === false.
 */

import { detectIntelligenceLayer } from "./detector.js";

export function createIntelligenceSeam(
  intelligenceConfig,
  fallbackLogger,
  hostRuntimeConfig = null,
  pluginVersion = "",
  consumeNewSession = null,
  { paths = null, hostAllowedModels = null } = {},
) {
  const config = intelligenceConfig ?? {};
  const enabled = config.enabled !== false;

  let state = enabled ? "detecting" : "disabled";
  let adapter = null;
  let detectionError = null;
  let detectionResult = null;
  let detectionPromise = null;

  function detect() {
    if (!enabled) return Promise.resolve();
    if (detectionPromise) return detectionPromise;
    detectionPromise = (async () => {
      try {
      // registryPath is config-driven (deployment DATA); detector defaults to a
      // path relative to the layer when unset. No workspace path hardcoded.
        const result = await detectIntelligenceLayer(config.path, config.registryPath, pluginVersion, {
          allowReleaseCandidate: config.allowReleaseCandidate === true,
          paths,
        });
        detectionResult = result;

        if (result.present) {
        // LAZY DYNAMIC IMPORT — the only line in the seam that touches
        // adapter.js, and adapter.js is the only file that imports from the
        // licensed layer.
          const { createAdapter } = await import("./adapter.js");
          adapter = await createAdapter({
            intelligencePath: result.resolvedPath,
            version: result.version,
            shadow: config.shadow === true,
            fallbackLogger,
            consumeNewSession,
          });
          state = "available";
          try {
            fallbackLogger?.info?.(
              `togglelogic seam: intelligence layer available (v${result.version}).`
            );
          } catch { /* ignore */ }
        } else {
          state = "absent";
          try {
            fallbackLogger?.info?.(
              `togglelogic seam: intelligence layer absent (${result.reason}). ` +
                `Plugin will operate in passthrough/configured/cheap modes.`
            );
          } catch { /* ignore */ }
        }
      } catch (err) {
        state = "absent";
        detectionError = err;
        throw err;
      }
    })();
    return detectionPromise;
  }

  function status() {
    return state;
  }

  /**
   * Returns { modelOverride?, providerOverride?, details? } or null. null means
   * "decline to choose" — the interceptor falls back to passthrough.
   */
  async function classify(request) {
    if (state === "detecting") {
      try {
        await detect();
      } catch {
        return null;
      }
    }
    if (state !== "available" || !adapter) return null;
    // Seam ABI 1.1: the host's allowed-model list for this run's agent, read-only.
    let allowed = null;
    if (typeof hostAllowedModels === "function") {
      try { allowed = hostAllowedModels(request?.agent ?? request?.hookContext?.agentId ?? null); } catch { allowed = null; }
    }
    return adapter.classify(allowed ? { ...request, hostAllowedModels: allowed } : request, hostRuntimeConfig);
  }

  /**
   * Free 2.4.0 — synchronous capability-floor query for a work class.
   * Given { ref, requires, latencyBudgetMs } the licensed layer answers this
   * box's observed capabilities and p95 latency; returns null when the layer is
   * absent or cannot answer (the caller then falls back to the deployment's
   * declared capability DATA, and loud-fails if neither can answer). SYNCHRONOUS
   * by contract: it must read only pre-warmed state — never block the hot path on
   * a reachability probe (a cold layer returns null → config fallback).
   */
  function queryCapability(query) {
    if (state !== "available" || !adapter || typeof adapter.queryCapability !== "function") return null;
    try { return adapter.queryCapability(query, hostRuntimeConfig); } catch { return null; }
  }

  function info() {
    return {
      state,
      detectionResult,
      error: detectionError ? String(detectionError.message ?? detectionError) : null,
    };
  }

  return { detect, status, classify, queryCapability, info };
}
