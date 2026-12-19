/*
 * ToggleLogic (Free Tier) — licensed-layer detector.
 * (c) 2026 Motherboard, Inc. Source-available under the ToggleLogic Free-Tier
 * License (see LICENSE). PATENT PENDING.
 *
 * Read-only filesystem probe for an OPTIONAL, separately-licensed ToggleLogic
 * Intelligence layer. Never throws. No deployment-specific paths: the model-registry
 * location is config-driven, defaulting to a path RELATIVE to the configured
 * layer (not any deployment's workspace).
 *
 * Checks, in order (first failure short-circuits with a 'reason'):
 *   1. Configured layer path exists and is a directory.
 *   2. package.json exists at that path and is valid JSON.
 *   3. package.json declares a version >= MIN_COMPATIBLE_VERSION.
 *   4. The normalized model registry exists at the configured/derived path.
 *
 * Returns { present: true, resolvedPath, version } or
 *         { present: false, reason, resolvedPath, version? }.
 */

import { promises as fs } from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { resolvePath } from "../path-utils.js";

const MIN_COMPATIBLE_VERSION = "1.0.0-alpha.2";

/**
 * @param configuredPath  intelligence.path — where a licensed layer would live.
 * @param registryPath    intelligence.registryPath — optional. When unset,
 *                        defaults to "<layer>/normalized.json" (neutral; the
 *                        registry ships WITH the licensed layer). Deployments
 *                        with a non-standard registry location supply it here
 *                        as DATA — the plugin hardcodes no workspace path.
 */
export const INTELLIGENCE_SEAM_ABI = 1;
// Seam ABI minor (Free 2.7.1): 1 = per-turn `turnInput` and `hostAllowedModels`
// context fields. A minor bump adds optional fields only, so a layer of any
// minor under the same major is accepted, and a layer may report its own minor
// as `seam_abi_minor` in its release manifest (informational).
export const INTELLIGENCE_SEAM_ABI_MINOR = 1;

export async function detectIntelligenceLayer(configuredPath, registryPath, pluginVersion = "", options = {}) {
  const resolvedPath = resolvePath(configuredPath ?? "~/togglelogic-intelligence", options.paths ?? null);

  // 1. Path must exist and be a directory.
  let stats;
  try {
    stats = await fs.stat(resolvedPath);
  } catch {
    return { present: false, reason: "path not found", resolvedPath };
  }
  if (!stats.isDirectory()) {
    return { present: false, reason: "path is not a directory", resolvedPath };
  }

  // 2. package.json must exist and parse.
  const pkgPath = path.join(resolvedPath, "package.json");
  let pkg;
  try {
    pkg = JSON.parse(await fs.readFile(pkgPath, "utf8"));
  } catch (err) {
    return { present: false, reason: `package.json missing or invalid: ${err.message}`, resolvedPath };
  }

  // 3. Version must be present and compatible.
  const version = typeof pkg.version === "string" ? pkg.version : null;
  if (!version) {
    return { present: false, reason: "package.json has no version field", resolvedPath };
  }
  if (!isVersionCompatible(version, MIN_COMPATIBLE_VERSION)) {
    return { present: false, reason: `version ${version} below minimum ${MIN_COMPATIBLE_VERSION}`, resolvedPath, version };
  }

  // Released private Intelligence builds must declare the pairwise contract.
  // Development snapshots without it remain unavailable; the public plugin
  // never guesses compatibility from a package version alone.
  const manifestPath = path.join(resolvedPath, "release-manifest.json");
  let manifest;
  try {
    manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
  } catch (err) {
    return { present: false, reason: `release manifest missing or invalid: ${err.message}`, resolvedPath, version };
  }
  if (manifest.product !== "togglelogic-intelligence" || manifest.version !== version) {
    return { present: false, reason: "release manifest identity mismatch", resolvedPath, version };
  }
  const acceptedReleaseState = manifest.release_state === "released" ||
    (manifest.release_state === "release_candidate" && options.allowReleaseCandidate === true);
  if (!acceptedReleaseState) {
    return { present: false, reason: `release state is ${manifest.release_state ?? "missing"}`, resolvedPath, version };
  }
  if (manifest.seam_abi !== INTELLIGENCE_SEAM_ABI) {
    return { present: false, reason: `seam ABI mismatch: expected ${INTELLIGENCE_SEAM_ABI}`, resolvedPath, version };
  }
  if (manifest.entrypoint !== "src/classifier.js" || !/^[a-f0-9]{64}$/.test(manifest.entrypoint_sha256 || "")) {
    return { present: false, reason: "classifier entrypoint integrity metadata missing or invalid", resolvedPath, version };
  }
  try {
    const classifier = await fs.readFile(path.join(resolvedPath, manifest.entrypoint));
    const actualHash = crypto.createHash("sha256").update(classifier).digest("hex");
    if (actualHash !== manifest.entrypoint_sha256) {
      return { present: false, reason: "classifier entrypoint hash mismatch", resolvedPath, version };
    }
  } catch (err) {
    return { present: false, reason: `classifier entrypoint unavailable: ${err.message}`, resolvedPath, version };
  }
  const compatibility = manifest.plugin_compatibility || {};
  if (!pluginVersion || !versionInRange(pluginVersion, compatibility.minimum, compatibility.maximum_exclusive)) {
    return { present: false, reason: `plugin ${pluginVersion || "unknown"} outside Intelligence compatibility interval`, resolvedPath, version };
  }

  // 4. Normalized model registry must exist. Config-driven; neutral default is
  //    RELATIVE to the layer — no deployment/workspace path is hardcoded here.
  const resolvedRegistry =
    typeof registryPath === "string" && registryPath.length > 0
      ? resolvePath(registryPath, options.paths ?? null)
      : path.join(resolvedPath, "normalized.json");
  try {
    await fs.access(resolvedRegistry);
  } catch {
    return { present: false, reason: `model registry missing at ${resolvedRegistry}`, resolvedPath, version };
  }

  const seamAbiMinor = Number.isInteger(manifest.seam_abi_minor) && manifest.seam_abi_minor >= 0 ? manifest.seam_abi_minor : 0;
  return { present: true, resolvedPath, version, seamAbiMinor };
}

function versionInRange(actual, minimum, maximumExclusive) {
  return Boolean(parseVersion(actual) && parseVersion(minimum) && parseVersion(maximumExclusive))
    && compareVersions(actual, minimum) >= 0
    && compareVersions(actual, maximumExclusive) < 0;
}

function compareVersions(left, right) {
  const a = parseVersion(left); const b = parseVersion(right);
  for (const key of ["major", "minor", "patch"]) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
  }
  if (a.prerelease === b.prerelease) return 0;
  if (!a.prerelease) return 1;
  if (!b.prerelease) return -1;
  return a.prerelease < b.prerelease ? -1 : 1;
}

/**
 * Minimal semver-compatible comparison for our prerelease scheme.
 * Format: MAJOR.MINOR.PATCH[-prerelease]. Returns true if `actual` >= `min`.
 */
function isVersionCompatible(actual, min) {
  const a = parseVersion(actual);
  const m = parseVersion(min);
  if (!a || !m) return false;
  if (a.major !== m.major) return a.major > m.major;
  if (a.minor !== m.minor) return a.minor > m.minor;
  if (a.patch !== m.patch) return a.patch > m.patch;
  if (!a.prerelease && !m.prerelease) return true;
  if (!a.prerelease && m.prerelease) return true;
  if (a.prerelease && !m.prerelease) return false;
  return a.prerelease >= m.prerelease;
}

function parseVersion(v) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/.exec(v);
  if (!match) return null;
  return {
    major: parseInt(match[1], 10),
    minor: parseInt(match[2], 10),
    patch: parseInt(match[3], 10),
    prerelease: match[4] ?? null,
  };
}
