/*
 * ToggleLogic (Free Tier) — capability registration and host hook wiring.
 * (c) 2026 Motherboard, Inc. Source-available under the ToggleLogic Free-Tier
 * License (see LICENSE); all rights reserved.
 * PATENT PENDING.
 */
import { hostname } from "node:os";
import { createLineageResolver, auditFallbackPlan } from "../../routing/lineage-resolver.js";
import { warnConfiguredRouteCollisions } from "../../config/normalize.js";
import { createProviderAvailability } from "../../usage/provider-refusal.js";
import { createUsageEvents } from "../../usage/events.js";
import { createRequestCorrelation } from "../../routing/request-correlation.js";
import { createInterceptor } from "./interceptor.js";
import { createIntelligenceSeam } from "../../intelligence/seam.js";
import { createHostAllowedModels } from "../../intelligence/turn-context.js";
import { createLogger as createRoutingLogger } from "../../observability/logger.js";
import { createOwnerOverrideAskHandler, createPinReleaseNotifier } from "./owner-override-ask.js";
import { createPinLifetime } from "../../routing/pin-lifetime.js";
import { createCostObserver } from "../../usage/cost-observer.js";
import { createApprovalGate } from "../../governance/approval-gate.js";
import { createPricing } from "../../usage/pricing.js";
import { createNewSessionTracker, newSessionStateDir } from "../../routing/new-session-tracker.js";
import { EVENTS, OUTCOMES } from "../../audit/audit-events.js";
import { openClawPaths } from "./paths.js";
import { recoverInterruptedRecords } from "../../routing/outcomes.js";
import { systemClock } from "../../core/clock.js";
import { isConversationAccessGranted, conversationAccessDeniedMessage, conversationAccessDeniedAuditDetails } from "./conversation-access.js";

export function buildRuntimeConfigFromApiConfig(cfg) {
  const out = { byProvider: {}, byModel: {}, acceptedModelRefs: [] };
  for (const [provider, value] of Object.entries(cfg?.models?.providers || {})) {
    if (value?.agentRuntime?.id) out.byProvider[provider] = value.agentRuntime.id;
  }
  for (const [ref, value] of Object.entries(cfg?.agents?.defaults?.models || {})) {
    out.acceptedModelRefs.push(ref);
    if (value?.agentRuntime?.id) out.byModel[ref] = value.agentRuntime.id;
  }
  return out;
}

// One unref'd interval that runs every sweeper. A throwing sweeper never stops
// the others, and the sweeps also run on every hook, so a timer that cannot start
// loses nothing but promptness.
export function startSweepTimer(sweepers, { intervalMs = 60_000, setIntervalFn = setInterval } = {}) {
  try {
    const timer = setIntervalFn(() => { for (const sweep of sweepers) { try { sweep(); } catch { /* best effort */ } } }, intervalMs);
    timer?.unref?.();
    return timer;
  } catch { return null; }
}

// 2.7.0-rc.2: host run-error signals for request correlation. Both observe only
// and return nothing.
export function observeAgentEnd(requestCorrelation, event, context) {
  if (event?.success !== false) return;
  const run = (typeof event?.runId === "string" && event.runId.trim()) || (typeof context?.runId === "string" && context.runId.trim()) || null;
  if (run) requestCorrelation.endRunError({ run });
}
export function observeScheduledRunFinished(requestCorrelation, event) {
  if (event?.action !== "finished" || event?.status !== "error") return;
  const session = typeof event?.sessionKey === "string" && event.sessionKey.trim() ? event.sessionKey.trim() : null;
  if (session) requestCorrelation.endRunError({ session });
}

// 2.7.0-rc.3: OpenClaw hosts before 2026.11.10 can close a plugin's invocation
// scope before late post-turn hooks are delivered; the host then fails the
// agent_end call before the handler runs and logs an error for it. agent_end is
// registered only on hosts that report 2026.11.10 or later. A prerelease of that
// version, or a version the host does not report, counts as older.
export const AGENT_END_MIN_HOST_VERSION = "2026.11.10";
export function hostSupportsAgentEnd(hostVersion) {
  const match = typeof hostVersion === "string" ? /^v?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?/.exec(hostVersion.trim()) : null;
  if (!match) return false;
  const have = match.slice(1, 4).map(Number);
  const need = AGENT_END_MIN_HOST_VERSION.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (have[i] !== need[i]) return have[i] > need[i];
  return !match[4];
}
function readHostVersion(api) {
  try { const v = api?.runtime?.version; return typeof v === "string" && v.trim() ? v.trim() : null; } catch { return null; }
}

export function registerCapabilities({ api, audit, fallbackLogger, version, config, paths = openClawPaths(), clock = systemClock, spawnFn = undefined }) {
  const requestCorrelation = createRequestCorrelation({ now: clock, settleCeilingMs: config.routing.settleCeilingMinutes * 60_000 });
  // A decision whose model call never arrives is written, once, when its settle
  // window ends. One timer sweeps both the request correlation and the held
  // preflight decisions; it never keeps the host process alive.
  const sweepers = [() => requestCorrelation.sweep()];
  startSweepTimer(sweepers);
  const usageEvents = createUsageEvents({ config: config.costVisibility.events, audit, fallbackLogger,
    deploymentId: config.costVisibility.attribution.deploymentId || hostname().toLowerCase(), costCenter: config.costVisibility.attribution.costCenter, now: clock, paths });
  // 2.7.1-rc.2: provider refusals (billing / auth) make a provider ineligible
  // for routing.refusalCooldownMinutes. The state is persisted under the plugin
  // state directory and read at load, so a restart does not forget it. Needed by
  // routing as well as cost visibility, so it exists when either is enabled.
  const availability = config.features.costVisibility.enabled || config.features.routing.enabled
    ? createProviderAvailability({ refusalCooldownMinutes: config.routing.refusalCooldownMinutes,
      statePath: paths.resolve(config.routing.refusalStatePath), logger: fallbackLogger,
      emit: (event, data) => { void usageEvents.emit(event, data); } }) : null;
  const sharedPricing = createPricing(config.costVisibility.pricing, fallbackLogger, { paths, now: clock });
  const lineageResolver = createLineageResolver({ lineages: config.routing?.fallbackLineages, hostConfig: api?.config, pricing: sharedPricing, availability });
  const registered = [];
  const gates = [];
  const mark = (id, enabled, reason) => gates.push({ id, enabled, reason });

  // M6 §7: the taskPins capability gate. `enabled` tracks ownerOverride; its
  // reason flips from "no-task-labels-seen" to "active" the first time a decision
  // observes a non-null labelSeen, so an operator can tell at a glance whether
  // per-task routing is actually reaching the engine (a deployment can run with
  // zero labelled turns and silently never benefit from routes or task pins).
  const taskPinsEnabled = config.ownerOverride?.enabled === true;
  const taskPinsSeen = { any: false };

  // 2.1.5: audit-write failures are loud. Forward each rate-limited failure
  // report to the usage-events stream (an independent sink), record the audit
  // capability gate, and repeat an error-level log at every session start while
  // the audit sink is still failing (session_start is a non-gated lifecycle hook).
  if (typeof audit?.health === "function") {
    audit.onFailureReport?.((info) => usageEvents.emit("audit_write_failed", info));
    const health = audit.health();
    gates.push({ id: "audit", enabled: health.enabled, reason: health.reason, ready: health.ready });
    if (health.enabled) {
      api.on("session_start", () => {
        const now = audit.health();
        if (now.ready) return;
        try {
          fallbackLogger?.error?.(`togglelogic-audit: audit capability NOT READY (${now.failures.lastErrorCode}); ` +
            `${now.failures.current} record(s) not written since ${now.failures.firstFailureAt}.`);
        } catch {}
      });
    }
  }

  let costObserver = null;
  if (config.features.routing.enabled || config.routing?.invalidFallbackLineages?.length) {
    auditFallbackPlan({ hostConfig: api?.config, lineages: config.routing?.fallbackLineages,
      invalidLineages: config.routing?.invalidFallbackLineages, audit, logger: fallbackLogger });
  }
  // M6 §3.5: configuredRoutes keys normalize to lowercase+trim; warn loudly if
  // two keys collided (the last was kept) so a silent routing change is visible.
  warnConfiguredRouteCollisions(config.configuredRoutesCollisions, { audit, logger: fallbackLogger });
  if (config.features.routing.enabled && !isConversationAccessGranted(api)) {
    // Routing is enabled, but the host did not grant this non-bundled plugin
    // permission to register conversation hooks. Those hooks (before_model_resolve
    // and the governed-escalation hooks) would be blocked by the host, so turns
    // silently fall through to the host default model. Rather than register hooks
    // that never fire, make the condition observable three ways: an error-level
    // startup message, a routing.skipped audit event (now and on each
    // session_start — a non-gated lifecycle hook that still fires), and a
    // not-ready routing capability gate (ready:false) recorded in the
    // plugin.register audit below.
    //
    // NOTE: OpenClaw 2026.9.9 does not run an external plugin's registered health
    // checks in `openclaw doctor` (doctor loads external plugins with
    // activate:false and never calls their register()). So the readiness signal
    // here is the capability gate + the error log + the routing.skipped audit —
    // NOT a doctor finding. The reusable check in ./health/conversation-access-check.js
    // ships as a tested primitive for hosts/bundlings that DO run plugin health.
    try { fallbackLogger?.error?.(conversationAccessDeniedMessage()); } catch {}
    audit.emit({ event: EVENTS.ROUTING_SKIPPED, outcome: OUTCOMES.SKIP, principal: { source: "plugin-host" }, details: conversationAccessDeniedAuditDetails(config.mode) });
    api.on("session_start", () => {
      audit.emit({ event: EVENTS.ROUTING_SKIPPED, outcome: OUTCOMES.SKIP, principal: { source: "plugin-host" }, details: conversationAccessDeniedAuditDetails(config.mode) });
    });
    gates.push({ id: "routing", enabled: false, reason: "conversation-access-denied", ready: false });
    gates.push({ id: "governedEscalation", enabled: false, reason: "conversation-access-denied", ready: false });
  } else if (config.features.routing.enabled) {
    const routingLogger = createRoutingLogger(config.logging, fallbackLogger, { paths });
    // 2.4.0-rc.5: a record still "pending" from a previous process gets one
    // "interrupted_by_restart" outcome line. Best effort; never blocks routing.
    // 2.7.1-rc.2: only the gateway runs this sweep (gateway_start is delivered by
    // the gateway, never to a command-line process that loads plugins), and a
    // record whose owning process is still alive is never marked.
    api.on("gateway_start", () => { void recoverInterruptedRecords({ logger: routingLogger, version }).catch(() => {}); }, { priority: 10 });
    const newSessions = createNewSessionTracker({ stateDir: newSessionStateDir(paths) });
    const seam = createIntelligenceSeam(config.intelligence, fallbackLogger, buildRuntimeConfigFromApiConfig(api?.config), version, newSessions.consume, { paths, hostAllowedModels: createHostAllowedModels(api?.config) });
    const governed = config.features.governedEscalation.enabled
      ? createApprovalGate({ config: config.governedEscalation, pricing: createPricing(config.costVisibility.pricing, fallbackLogger, { paths, now: clock }), now: clock, paths }) : null;
    // 2.5.0: owner-pin task lifetime. Observes the covered run's final reply
    // (reply_payload_sending kind "final") and settled attempts (llm_output);
    // both observers return nothing and never change a reply. The sweep finds
    // ended runs and lapsed pins. Sticky pins are untouched.
    const pinLifetime = config.ownerOverride?.enabled === true
      ? createPinLifetime({ ownerOverride: config.ownerOverride, paths, clock, audit, fallbackLogger,
        notify: createPinReleaseNotifier({ config, paths, ...(spawnFn ? { spawnFn } : {}) }) }) : null;
    if (pinLifetime) {
      sweepers.push(() => pinLifetime.sweep());
      api.on("reply_payload_sending", (event, context) => { pinLifetime.observeReply(event, context); }, { priority: 10 });
      api.on("llm_output", (event, context) => { pinLifetime.observeOutput(event, context); }, { priority: 10 });
    }
    const interceptor = createInterceptor({ config, hostConfig: api?.config, hostSession: () => { try { return api?.runtime?.agent?.session ?? null; } catch { return null; } }, logger: routingLogger, seam, version, audit, governedEscalation: governed, requestCorrelation, availability, lineageResolver, usageEvents, fallbackLogger, paths, onLabelSeen: () => { taskPinsSeen.any = true; }, pinLifetime, pricing: sharedPricing });
    // The image guard reads catalog modalities from memory only; load them from
    // the local price cache at startup (a file read, never a fetch) so it can
    // answer from the first turn.
    void Promise.resolve().then(() => sharedPricing.loadCachedModalities()).catch(() => {});
    sweepers.push(() => interceptor.sweep());
    api.on("session_start", (event, context) => newSessions.mark({ sessionId: event?.sessionId || context?.sessionId, sessionKey: event?.sessionKey || context?.sessionKey }));
    api.on("before_model_resolve", interceptor, { priority: 100 });
    // 2.5.0-rc.3: a run's final reply ends the run; its decisions still waiting
    // for a model call can then settle. Observe only; returns nothing.
    api.on("reply_payload_sending", (event, context) => { requestCorrelation.endRun(event, context); }, { priority: 10 });
    // 2.6.0-rc.2: a run that started a model attempt is live; another run's final
    // reply in its session does not end it. Observe only; returns nothing.
    api.on("llm_input", (event, context) => { requestCorrelation.noteAttempt(event, context); }, { priority: 10 });
    // 2.7.0-rc.2: a run that ends in an error before any model call settles its
    // waiting decisions no_model_call "run_error" after the grace (request-
    // correlation.js). Signals: an agent end with an error (by run id) and a
    // scheduled run that finished in error (by its session). Observe only.
    // 2.7.0-rc.3: agent_end only on hosts >= AGENT_END_MIN_HOST_VERSION. The
    // handler captures and returns; it never awaits and never throws.
    const hostVersion = readHostVersion(api);
    if (hostSupportsAgentEnd(hostVersion)) {
      api.on("agent_end", (event, context) => {
        try { observeAgentEnd(requestCorrelation, event, context); }
        catch (error) { try { fallbackLogger?.debug?.(`togglelogic: agent_end observation skipped: ${error?.message || error}`); } catch {} }
      }, { priority: 10 });
    } else {
      try {
        fallbackLogger?.info?.(`togglelogic: agent_end not observed on this host (OpenClaw ${hostVersion ?? "version not reported"}; needs ${AGENT_END_MIN_HOST_VERSION} or later, ` +
          "where late post-turn hooks run in an open plugin scope). Scheduled runs that fail before a model call still settle run_error; " +
          "an interactive run that fails before a model call settles at the settle ceiling.");
      } catch {}
    }
    api.on("cron_changed", (event) => { observeScheduledRunFinished(requestCorrelation, event); }, { priority: 10 });
    if (governed) {
      api.on("before_agent_reply", (event, context) => interceptor.preflight({ ...event, prompt: event?.cleanedBody || event?.prompt || "" }, context), { priority: 100, eligibleTriggers: ["user"] });
      api.on("before_agent_run", governed.beforeAgentRun, { priority: 100 });
      api.on("agent_turn_prepare", governed.prepareTurn, { priority: 100 });
      api.on("llm_output", governed.observeOutput, { priority: 100 });
      api.on("message_sending", governed.appendReceipt, { priority: 100 });
      api.on("reply_payload_sending", governed.prepareReplyPayload, { priority: 100 });
    }
    seam.detect().catch((error) => { try { fallbackLogger?.warn?.(`togglelogic: Intelligence detection failed: ${error?.message || error}`); } catch {} });
    registered.push("routing"); mark("routing", true, "configured");
    if (governed) { registered.push("governedEscalation"); mark("governedEscalation", true, "configured"); }
    else mark("governedEscalation", false, "disabled");
  } else {
    mark("routing", false, "disabled"); mark("governedEscalation", false, "routing disabled");
  }

  if (config.features.ownerOverrideAsk.enabled) {
    api.on("message_sending", createOwnerOverrideAskHandler({ config, fallbackLogger, paths }), { priority: 50 });
    registered.push("ownerOverrideAsk"); mark("ownerOverrideAsk", true, "configured");
  } else mark("ownerOverrideAsk", false, "disabled");

  // M6 §7: the taskPins gate's reason is LIVE (a getter), so a later read reflects
  // whether a labelled turn has reached the engine since registration.
  gates.push({ id: "taskPins", enabled: taskPinsEnabled, ready: true,
    get reason() { return taskPinsEnabled ? (taskPinsSeen.any ? "active" : "no-task-labels-seen") : "disabled"; } });

  if (availability) api.on("llm_output", (event, context) => availability.observe(event, requestCorrelation.peek(event, context)), { priority: 60 });
  if (config.features.costVisibility.enabled) {
    costObserver = createCostObserver({ config, hostConfig: api?.config, audit, fallbackLogger, requestCorrelation, usageEvents, deps: { pricing: sharedPricing, paths, now: clock } });
    api.on("llm_output", costObserver.handler, { priority: 50 });
    registered.push("costVisibility"); mark("costVisibility", true, "configured");
  } else mark("costVisibility", false, "disabled");

  return { registered, gates, usageEvents, costObserver, availability };
}
