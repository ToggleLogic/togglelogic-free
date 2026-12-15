/*
 * ToggleLogic (Free Tier) — optional sessionKind / jobLabel tag on cost rows and routing records.
 * (c) 2026 Motherboard, Inc. Source-available under the ToggleLogic Free-Tier
 * License (see LICENSE); all rights reserved.
 * PATENT PENDING.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { jobTag, cleanJobLabel, SESSION_KINDS, JOB_LABEL_MAX } from "../src/usage/job-tag.js";
import { readRoutingWithOutcomes } from "../src/routing/outcomes.js";
import { createRequestCorrelation } from "../src/routing/request-correlation.js";
import { createInterceptor } from "../src/routing/interceptor.js";
import { createCostObserver } from "../src/usage/cost-observer.js";
import { createLogger } from "../src/observability/logger.js";
import { createAuditLogger } from "../src/audit/audit-logger.js";
import { normalizeConfig } from "../src/config/normalize.js";

const output = { provider: "example", model: "model", usage: { input: 100, output: 10 } };
const pricing = {
  async resolve() { return { provider: "example", priced: true, inputPerM: 1, outputPerM: 2 }; },
  costUsd() { return 0.00012; },
};

// One host context per kind, in the shapes the host uses (agent-scoped session keys).
const KINDS = {
  main: { ctx: { agentId: "main", sessionKey: "agent:main:main", trigger: "user", runId: "run-main" }, tag: { sessionKind: "main", jobLabel: "main" } },
  subagent: { ctx: { agentId: "research", sessionKey: "agent:research:subagent:7f3c2a", trigger: "user", runId: "run-sub" }, tag: { sessionKind: "subagent", jobLabel: "research" } },
  cron: { ctx: { agentId: "main", sessionKey: "agent:main:cron:job-42:run:r9", trigger: "cron", jobId: "job-42", runId: "run-cron" }, tag: { sessionKind: "cron", jobLabel: "job-42" } },
  other: { ctx: { agentId: "main", sessionKey: "agent:main:main", trigger: "heartbeat", runId: "run-hb" }, tag: { sessionKind: "other", jobLabel: "main" } },
};

test("jobTag: one kind per host context shape", () => {
  for (const [kind, { ctx, tag }] of Object.entries(KINDS)) assert.deepEqual(jobTag(ctx), tag, kind);
  assert.deepEqual(Object.keys(KINDS).sort(), [...SESSION_KINDS].sort());
});

test("jobTag: cron is read from the trigger or the session key shape; a job name is preferred to the job id", () => {
  assert.deepEqual(jobTag({ trigger: "cron", jobId: "a1b2", agentId: "main" }), { sessionKind: "cron", jobLabel: "a1b2" });
  assert.deepEqual(jobTag({ sessionKey: "agent:main:cron:nightly-report" }), { sessionKind: "cron", jobLabel: "nightly-report" });
  assert.deepEqual(jobTag({ trigger: "cron", jobId: "a1b2", jobName: "Weekly digest" }), { sessionKind: "cron", jobLabel: "Weekly digest" });
  // A cron run with no job identity at all falls back to the agent id.
  assert.deepEqual(jobTag({ trigger: "cron", agentId: "ops" }), { sessionKind: "cron", jobLabel: "ops" });
});

test("jobTag: a sub-agent marker wins over the trigger; every non-user, non-cron trigger is other", () => {
  assert.equal(jobTag({ trigger: "cron", sessionKey: "agent:main:subagent:x" }).sessionKind, "subagent");
  assert.equal(jobTag({ sessionKey: "agent:main:subagent:a:subagent:b" }).sessionKind, "subagent");
  for (const trigger of ["heartbeat", "event", "memory", "manual", "overflow", "something-new"]) {
    assert.equal(jobTag({ trigger, agentId: "main" }).sessionKind, "other", trigger);
  }
  // No trigger: an agent-scoped key that is not a sub-agent or a cron run is main.
  assert.deepEqual(jobTag({ sessionKey: "agent:main:examplechat:direct:abc" }), { sessionKind: "main", jobLabel: "main" });
});

test("jobTag: feature-detected — a host that supplies nothing gets neither key", () => {
  for (const ctx of [undefined, null, {}, { runId: "r" }, { sessionKey: "  " }, { trigger: "" }, "text", 42]) {
    assert.deepEqual(jobTag(ctx), {}, JSON.stringify(ctx));
  }
  // A non-agent-scoped key with no trigger gives no kind (the shape is unknown).
  assert.deepEqual(jobTag({ sessionKey: "opaque-key" }), {});
});

test("jobLabel: at most 64 chars; never message text, user identifiers or the raw session key", () => {
  const long = "x".repeat(200);
  assert.equal(jobTag({ trigger: "cron", jobName: long }).jobLabel.length, JOB_LABEL_MAX);
  assert.equal(cleanJobLabel("  multi\nline\tname  "), "multi line name");
  assert.equal(cleanJobLabel("person@example.com"), null);
  assert.equal(cleanJobLabel("+15551234567"), null);
  assert.equal(cleanJobLabel("1234567890"), null);
  assert.equal(cleanJobLabel("agent:main:main"), null);
  assert.equal(cleanJobLabel("cron:job:run:1"), null);
  assert.equal(cleanJobLabel(""), null);
  assert.equal(cleanJobLabel(12), null);
  const ctx = {
    agentId: "main", trigger: "user", sessionKey: "agent:main:examplechat:direct:5550001",
    senderId: "5550001", chatId: "5550001", accountId: "acct-1", channelContext: { sender: { id: "5550001", name: "Pat" } },
  };
  const event = { prompt: "please summarise my secret plan", attachments: [{ kind: "image" }] };
  const tag = jobTag(ctx, event);
  assert.deepEqual(tag, { sessionKind: "main", jobLabel: "main" });
  const text = JSON.stringify(tag);
  for (const forbidden of ["secret", "5550001", "acct-1", "Pat", "examplechat", "agent:main:"]) assert.ok(!text.includes(forbidden), forbidden);
});

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tl-jobtag-"));
  t.after(async () => {
    await observer.flushBalances(); await observer.budgets.flush();
    await Promise.all([routing.flush(), audit.flush(), cost.flush(), observer.events.flush()]);
    await fs.rm(dir, { recursive: true, force: true });
  });
  const config = normalizeConfig({ mode: "passthrough", costVisibility: { events: { path: path.join(dir, "events.jsonl") } } });
  const log = (name) => ({ enabled: true, path: path.join(dir, name), rotateSizeMb: 1 });
  const routing = createLogger(log("routing.jsonl"));
  const audit = createAuditLogger(log("audit.jsonl"));
  const cost = createLogger(log("cost.jsonl"));
  const requestCorrelation = createRequestCorrelation();
  const route = createInterceptor({ config, logger: routing, audit, version: "test", requestCorrelation, seam: { status: () => "unavailable" } });
  const observer = createCostObserver({ config, requestCorrelation, deps: { pricing, logger: cost } });
  const costRows = async () => { await cost.flush(); return (await fs.readFile(cost.path, "utf8")).trim().split("\n").map(JSON.parse); };
  const records = async () => { await routing.flush(); await routing.outcomes.flush(); return (await readRoutingWithOutcomes(routing.path)).records; };
  return { route, observer, costRows, records };
}

for (const [kind, { ctx, tag }] of Object.entries(KINDS)) {
  test(`${kind}: the routing record and its call row carry the same tag and still join 1:1 by requestId`, async (t) => {
    const f = await fixture(t);
    await f.route({ prompt: "hello there" }, ctx);
    await f.observer.handler({ ...output, runId: ctx.runId }, ctx);
    const [record] = await f.records();
    const [row] = (await f.costRows()).filter((r) => r.kind === "call");
    assert.equal(row.requestId, record.requestId);
    assert.equal(record.outcome, "model_call");
    assert.equal(row.schema, "togglelogic.fleet-usage.v1");
    assert.deepEqual({ sessionKind: record.sessionKind, jobLabel: record.jobLabel }, tag);
    assert.deepEqual({ sessionKind: row.sessionKind, jobLabel: row.jobLabel }, tag);
    assert.ok(!JSON.stringify(row).includes(ctx.sessionKey), "no raw session key on the cost row");
    assert.ok(!JSON.stringify(record).includes("hello there"), "no message text on the routing record");
  });
}

test("a null-requestId call row (routing-hook-not-invoked) still carries the tag the host supplies", async (t) => {
  const f = await fixture(t);
  // A routing hook saw run-a; the model call arrives for run-b of a cron job (no hook ran for it).
  await f.route({ prompt: "x" }, { sessionKey: "agent:main:main", runId: "run-a", agentId: "main" });
  await f.observer.handler({ ...output, runId: "run-b" }, { trigger: "cron", jobId: "nightly", agentId: "main", sessionKey: "agent:main:cron:nightly" });
  // No identity and no context at all: neither key.
  await f.observer.handler({ ...output });
  const rows = (await f.costRows()).filter((r) => r.kind === "call");
  assert.equal(rows[0].requestId, null);
  assert.equal(rows[0].requestIdReason, "routing-hook-not-invoked");
  assert.equal(rows[0].sessionKind, "cron");
  assert.equal(rows[0].jobLabel, "nightly");
  assert.equal(rows[1].requestId, null);
  assert.ok(!("sessionKind" in rows[1]) && !("jobLabel" in rows[1]));
});

test("backward compatible: the tag adds optional keys only; every 2.6.1 call-row key is unchanged", async (t) => {
  const f = await fixture(t);
  await f.observer.handler({ ...output, runId: "r1" }, { runId: "r1" });
  await f.observer.handler({ ...output, runId: "r2" }, KINDS.cron.ctx);
  const [plain, tagged] = (await f.costRows()).filter((r) => r.kind === "call");
  assert.ok(!("sessionKind" in plain) && !("jobLabel" in plain));
  const added = Object.keys(tagged).filter((k) => !(k in plain));
  assert.deepEqual(added.sort(), ["jobLabel", "sessionKind"]);
  for (const k of Object.keys(plain)) if (k !== "ts") assert.deepEqual(tagged[k], plain[k], k);
});
