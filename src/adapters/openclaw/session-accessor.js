/*
 * ToggleLogic (Free Tier) — OpenClaw host session accessor selection.
 * (c) 2026 Motherboard, Inc. Source-available under the ToggleLogic Free-Tier
 * License (see LICENSE); all rights reserved.
 * PATENT PENDING.
 *
 * The one place Free chooses how to read a host session entry. Detection runs
 * once per host session object:
 *   - the asynchronous accessor (getSessionEntryAsync, OpenClaw 2026.10.5 and
 *     later) is used whenever the host provides it; the synchronous accessor
 *     is then never read or called;
 *   - only when the asynchronous accessor is absent (OpenClaw 2026.9.9 to
 *     2026.10.4, where the synchronous accessor is the current API) is the
 *     synchronous accessor used, as in 2.6.0;
 *   - with neither, null: the caller keeps 2.6.0's behaviour for a host
 *     without a session accessor.
 */

const detected = new WeakMap();

function detect(hostSession) {
  const asyncRead = hostSession.getSessionEntryAsync;
  if (typeof asyncRead === "function") {
    return { kind: "async", read: (params) => asyncRead.call(hostSession, params) };
  } else {
    // Guarded fallback: reached only when the host has no asynchronous accessor.
    const syncRead = hostSession.getSessionEntry;
    if (typeof syncRead === "function") {
      return { kind: "sync", read: (params) => syncRead.call(hostSession, params) };
    }
  }
  return null;
}

// Returns { kind: "async" | "sync", read(params) } or null. `read` may return
// a value or a promise; callers await it.
export function resolveSessionAccessor(hostSession) {
  if (!hostSession || (typeof hostSession !== "object" && typeof hostSession !== "function")) return null;
  if (detected.has(hostSession)) return detected.get(hostSession);
  let accessor = null;
  try { accessor = detect(hostSession); } catch { accessor = null; }
  detected.set(hostSession, accessor);
  return accessor;
}
