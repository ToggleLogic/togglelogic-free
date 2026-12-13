/*
 * ToggleLogic (Free Tier) — session-pin provenance via the host session accessor.
 * (c) 2026 Motherboard, Inc. Source-available under the ToggleLogic Free-Tier
 * License (see LICENSE); all rights reserved.
 */
// 2.1.4: session pins are read through the host's read-only session accessor
// so provenance is known on SQLite-backed OpenClaw. Legacy sessions.json
// remains the fallback. 2.6.1: the accessor is
// api.runtime.agent.session.getSessionEntryAsync (OpenClaw 2026.11.4+).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeConfig } from "../src/config/normalize.js";
import { createInterceptor } from "../src/routing/interceptor.js";
import { isProtectedUserSessionSelection, readHostSessionEntry, readSessionSelection, readSessionSelectionAsync } from "../src/routing/session-store.js";

const DEFAULT = "anthropic/claude-haiku-4-5";
const hostConfig = {
  session: { store: "/nonexistent-tl-214/{agentId}/sessions.json" },
  agents: { defaults: { model: { primary: DEFAULT, fallbacks: ["anthropic/claude-sonnet-4-6"] } } },
};
const ctx = (sessionKey, model = "claude-haiku-4-5", provider = "anthropic") =>
  ({ sessionKey, agentId: "main", modelProviderId: provider, modelId: model });

function hostSessionWith(entries, calls = []) {
  return { getSessionEntryAsync: async (params) => { calls.push(params); return entries[params.sessionKey]; } };
}
function harness({ hostSession = null, routeTo = "anthropic/claude-sonnet-4-6" } = {}) {
  const decisions = [], events = [];
  const interceptor = createInterceptor({
    config: normalizeConfig({ mode: "cheap", cheapHeuristic: { default: routeTo }, features: { routing: { enabled: true } } }),
    hostConfig, hostSession,
    logger: { write: async (d) => { decisions.push(d); } },
    audit: { emit: (e) => events.push(e) },
    seam: { status: () => "unavailable", classify: async () => null },
    version: "test", configuredProviders: [], governedEscalation: null,
  });
  return { interceptor, decisions, events };
}
const absent = (events) => events.filter((e) => e.event === "session_pin_store_absent");

test("reader: host accessor found / missing / throws-then-legacy", async () => {
  const calls = [];
  const host = hostSessionWith({ "agent:main:x": { modelOverride: "claude-haiku-4-5", modelOverrideSource: "user" } }, calls);
  const found = await readSessionSelectionAsync(hostConfig, ctx("agent:main:x"), { hostSession: host });
  assert.equal(found.status, "found"); assert.equal(found.source, "host_runtime");
  assert.deepEqual(calls[0], { agentId: "main", sessionKey: "agent:main:x" }, "reads by agentId + sessionKey only");
  const missing = await readSessionSelectionAsync(hostConfig, ctx("agent:main:y"), { hostSession: host });
  assert.equal(missing.status, "missing_session_entry"); assert.equal(missing.source, "host_runtime");
  const broken = { getSessionEntryAsync: async () => { throw new Error("db locked"); } };
  const err = await readSessionSelectionAsync(hostConfig, ctx("agent:main:x"), { hostSession: broken });
  assert.equal(err.status, "read_error"); assert.equal(err.source, "legacy_file"); assert.equal(err.hostError, "db locked");
  const none = await readSessionSelectionAsync(hostConfig, ctx("agent:main:x"));
  assert.equal(none.source, "legacy_file", "no accessor → legacy file path (older hosts)");
});

test("reader: legacy sessions.json still honored when the host has no accessor", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tl214-"));
  const store = path.join(dir, "sessions.json");
  fs.writeFileSync(store, JSON.stringify({ "agent:main:z": { modelOverride: "claude-haiku-4-5", modelOverrideSource: "user" } }));
  const r = readSessionSelection({ session: { store } }, ctx("agent:main:z"));
  assert.equal(r.status, "found"); assert.equal(r.source, "legacy_file");
});

test("provenance: user protected; auto and default not", () => {
  assert.equal(isProtectedUserSessionSelection({ modelOverride: "m", modelOverrideSource: "user" }), true);
  assert.equal(isProtectedUserSessionSelection({ modelOverride: "m", modelOverrideSource: "auto" }), false);
  assert.equal(isProtectedUserSessionSelection({ modelOverride: "m", modelOverrideSource: "default" }), false);
});

test("a user pin EQUAL to the agent default is honored above routing (2.1.3 known limitation, fixed)", async () => {
  const host = hostSessionWith({ "agent:main:p": { providerOverride: "anthropic", modelOverride: "claude-haiku-4-5", modelOverrideSource: "user" } });
  const { interceptor, decisions, events } = harness({ hostSession: host });
  const out = await interceptor({ prompt: "Write a long design doc" }, ctx("agent:main:p"));
  assert.deepEqual(out, {}, "passthrough keeps the pinned model");
  assert.equal(decisions.at(-1).selectionReason, "user_selection");
  assert.equal(decisions.at(-1).selectionDetails.pin_source, "host_runtime");
  assert.equal(absent(events).length, 0, "no unreadable-store signal when the host accessor works");
});

test("without a pin, the default model is still routed normally", async () => {
  const h = harness({ hostSession: hostSessionWith({}) });
  await h.interceptor({ prompt: "hello" }, ctx("agent:main:n"));
  assert.ok(h.decisions.length > 0, "a routing decision was recorded");
  assert.notEqual(h.decisions.at(-1).selectionReason, "user_selection");
  assert.notEqual(h.decisions.at(-1).selectionReason, "request_selection");
});

test("a host AUTO override is not treated as a user selection", async () => {
  const host = hostSessionWith({ "agent:main:a": { providerOverride: "anthropic", modelOverride: "claude-sonnet-4-6", modelOverrideSource: "auto" } });
  const { interceptor, decisions } = harness({ hostSession: host, routeTo: DEFAULT });
  await interceptor({ prompt: "hi" }, ctx("agent:main:a", "claude-sonnet-4-6"));
  assert.ok(decisions.length > 0, "routing ran and recorded a decision");
  const reason = decisions.at(-1)?.selectionReason;
  assert.notEqual(reason, "request_selection"); assert.notEqual(reason, "user_selection");
});

test("an explicit one-off model that differs from a stored auto override is still honored", async () => {
  const host = hostSessionWith({ "agent:main:e": { providerOverride: "anthropic", modelOverride: "claude-sonnet-4-6", modelOverrideSource: "auto" } });
  const { interceptor, decisions } = harness({ hostSession: host });
  const out = await interceptor({ prompt: "hi" }, ctx("agent:main:e", "claude-opus-4-6"));
  assert.deepEqual(out, {});
  assert.equal(decisions.at(-1).selectionReason, "request_selection");
});

test("unreadable store is signalled once per run, with the host error, and no conversation content", async () => {
  const broken = { getSessionEntryAsync: async () => { throw new Error("db locked"); } };
  const { interceptor, events } = harness({ hostSession: broken });
  await interceptor({ prompt: "SENTINEL_214_A" }, ctx("agent:main:s1"));
  await interceptor({ prompt: "SENTINEL_214_B" }, ctx("agent:main:s2"));
  const a = absent(events);
  assert.equal(a.length, 1);
  assert.equal(a[0].details.hostError, "db locked");
  assert.doesNotMatch(JSON.stringify(a[0]), /SENTINEL_214/);
});

test("hostSession may be a lazy getter (capabilities passes api.runtime lazily)", async () => {
  const host = hostSessionWith({ "agent:main:l": { modelOverride: "claude-haiku-4-5", modelOverrideSource: "user" } });
  const { interceptor, decisions } = harness({ hostSession: () => host });
  await interceptor({ prompt: "x" }, ctx("agent:main:l"));
  assert.equal(decisions.at(-1).selectionReason, "user_selection");
});

// 2.6.1: getSessionEntryAsync replaces the deprecated synchronous accessor.
test("2.6.1: a host with only the deprecated synchronous accessor is not called; the legacy file path is used", async () => {
  let called = 0;
  const legacyOnly = { getSessionEntry: () => { called += 1; return { modelOverride: "claude-haiku-4-5", modelOverrideSource: "user" }; } };
  assert.equal(await readHostSessionEntry(legacyOnly, ctx("agent:main:x")), null);
  const r = await readSessionSelectionAsync(hostConfig, ctx("agent:main:x"), { hostSession: legacyOnly });
  assert.equal(r.source, "legacy_file");
  const { interceptor, decisions } = harness({ hostSession: legacyOnly });
  await interceptor({ prompt: "x" }, ctx("agent:main:sync"));
  assert.notEqual(decisions.at(-1).selectionReason, "user_selection");
  assert.equal(called, 0, "the synchronous accessor is never called");
});

test("2.6.1: a host accessor that rejects or returns a non-object behaves like 2.6.0", async () => {
  const rejected = await readHostSessionEntry({ getSessionEntryAsync: () => Promise.reject(new Error("worker gone")) }, ctx("agent:main:x"));
  assert.deepEqual(rejected, { status: "read_error", source: "host_runtime", sessionKey: "agent:main:x", error: "worker gone" });
  const thrown = await readHostSessionEntry({ getSessionEntryAsync: () => { throw new Error("sync throw"); } }, ctx("agent:main:x"));
  assert.equal(thrown.status, "read_error"); assert.equal(thrown.error, "sync throw");
  for (const value of [undefined, null, "str", 7]) {
    const r = await readHostSessionEntry({ getSessionEntryAsync: async () => value }, ctx("agent:main:x"));
    assert.equal(r.status, "missing_session_entry");
  }
  assert.equal(await readHostSessionEntry({ getSessionEntryAsync: async () => ({}) }, ctx("")), null, "no session key: no read");
});

test("2.6.1: a host read that does not settle is bounded and treated as a read error", async () => {
  const hang = { getSessionEntryAsync: () => new Promise(() => {}) };
  const started = Date.now();
  const r = await readHostSessionEntry(hang, ctx("agent:main:x"), { timeoutMs: 50 });
  assert.equal(r.status, "read_error"); assert.match(r.error, /timed out after 50 ms/);
  assert.ok(Date.now() - started < 1000);
  const sel = readSessionSelection(hostConfig, ctx("agent:main:x"), { hostLookup: r });
  assert.equal(sel.status, "read_error"); assert.equal(sel.source, "legacy_file"); assert.match(sel.hostError, /timed out/);
});

test("2.6.1: a lookup for another session key is ignored", () => {
  const lookup = { status: "found", source: "host_runtime", sessionKey: "agent:main:other", entry: { modelOverride: "m", modelOverrideSource: "user" } };
  const r = readSessionSelection(hostConfig, ctx("agent:main:x"), { hostLookup: lookup });
  assert.equal(r.source, "legacy_file");
});

test("2.6.1: the accessor is called once per decision, with agentId + sessionKey only", async () => {
  const calls = [];
  const host = hostSessionWith({ "agent:main:c": { providerOverride: "anthropic", modelOverride: "claude-haiku-4-5", modelOverrideSource: "user" } }, calls);
  const { interceptor, decisions } = harness({ hostSession: host });
  await interceptor({ prompt: "one" }, { ...ctx("agent:main:c"), agentId: "Main" });
  assert.equal(decisions.at(-1).selectionReason, "user_selection");
  assert.deepEqual(calls, [{ agentId: "main", sessionKey: "agent:main:c" }]);
});
