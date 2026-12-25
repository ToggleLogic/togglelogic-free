/*
 * ToggleLogic (Free Tier) — routing record outcome lines: merge and restart recovery.
 * (c) 2026 Motherboard, Inc. Source-available under the ToggleLogic Free-Tier
 * License (see LICENSE); all rights reserved.
 * PATENT PENDING.
 */
import { promises as fs } from "node:fs";
import { outcomePathFor } from "./outcome-path.js";

// 2.4.0-rc.5/rc.6: a routing record is written when the decision is made, with
// `outcome: "pending"` unless it is already settled. Exactly one outcome line
// (`kind: "routing_outcome"`, same requestId) is appended, to the sibling outcomes
// file (rc.6; never to the routing log itself), when it settles:
// model_call, no_model_call, superseded, handled_without_model,
// unsettled_at_ceiling (2.5.0-rc.3: still waiting when the settle ceiling
// passed), or interrupted_by_restart (a record still pending when the process stopped).
export const OUTCOME_KIND = "routing_outcome";
export const OUTCOME_LINE_FIELDS = ["kind", "requestId", "timestamp", "pluginVersion", "outcome"];
const PROCESS_STARTED_AT = Date.now();
const recovered = new Set();

export const isOutcomeLine = (value) => value?.kind === OUTCOME_KIND;

export function outcomeLine(decision, extra = {}) {
  return { kind: OUTCOME_KIND, requestId: decision.requestId, timestamp: new Date().toISOString(),
    pluginVersion: decision.pluginVersion ?? null, ...extra };
}

// Merge routing records with their outcome line by requestId. Reader contract:
// the first outcome line is the terminal one; a repeat is counted, not applied.
// Returns { records, outcomeLines, duplicateOutcomes, orphanOutcomes }.
export function mergeRoutingRecords(values) {
  const records = []; const byId = new Map(); const outcomes = [];
  for (const value of values) {
    if (!value || typeof value !== "object") continue;
    if (isOutcomeLine(value)) { outcomes.push(value); continue; }
    const merged = { ...value };
    records.push(merged);
    if (merged.requestId) byId.set(merged.requestId, merged);
  }
  let duplicateOutcomes = 0; let orphanOutcomes = 0;
  const applied = new Set();
  for (const line of outcomes) {
    const record = byId.get(line.requestId);
    if (!record) { orphanOutcomes++; continue; }
    if (applied.has(line.requestId)) { duplicateOutcomes++; continue; }
    applied.add(line.requestId);
    const { kind, requestId, timestamp, pluginVersion, ...rest } = line;
    Object.assign(record, rest, { outcomeAt: timestamp ?? null });
  }
  return { records, outcomeLines: outcomes.length, duplicateOutcomes, orphanOutcomes };
}

export function parseRoutingLines(text) {
  const values = [];
  for (const line of String(text).split("\n")) {
    if (!line.trim()) continue;
    try { values.push(JSON.parse(line)); } catch { /* a torn or foreign line is skipped */ }
  }
  return values;
}

async function readTail(file, maxBytes) {
  try {
    const handle = await fs.open(file, "r");
    try {
      const { size } = await handle.stat();
      const start = Math.max(0, size - maxBytes);
      const buffer = Buffer.alloc(size - start);
      await handle.read(buffer, 0, buffer.length, start);
      const text = buffer.toString("utf8");
      return parseRoutingLines(start > 0 ? text.slice(text.indexOf("\n") + 1) : text);
    } finally { await handle.close(); }
  } catch { return []; } // a missing file has nothing in it: no outcomes yet is not an error
}

// Reader helper: the routing log (and its first rotation) merged with the sibling
// outcomes file (and its first rotation) by requestId. A missing outcomes file
// means no outcomes yet.
export async function readRoutingWithOutcomes(routingLogPath, { maxBytes = 16 * 1024 * 1024 } = {}) {
  const outcomesPath = outcomePathFor(routingLogPath);
  const values = [];
  for (const file of [`${routingLogPath}.1`, routingLogPath, `${outcomesPath}.1`, outcomesPath]) values.push(...await readTail(file, maxBytes));
  return mergeRoutingRecords(values);
}

// Records still "pending" from before this process started get one
// "interrupted_by_restart" outcome line in the outcomes file. Reads the routing
// log and the outcomes file. Safe to call more than once: each path is recovered
// once per process.
// 2.7.1-rc.2: a record names its owning process (ownerPid). A record whose owner
// is still alive (this process, or another live process such as the gateway
// while a command-line process runs this) is never marked. Records written
// before ownerPid existed are judged by time only, as before.
export function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === "EPERM"; }
}

export async function recoverInterruptedRecords({ logger, version = null, startedAt = PROCESS_STARTED_AT, maxBytes = 16 * 1024 * 1024, isAlive = processAlive } = {}) {
  const target = logger?.path;
  if (!target || recovered.has(target)) return { written: 0 };
  recovered.add(target);
  const { records } = await readRoutingWithOutcomes(target, { maxBytes });
  const sink = logger.outcomes ?? logger;
  let written = 0;
  for (const record of records) {
    if (record.outcome !== "pending" || !record.requestId) continue;
    const at = Date.parse(record.timestamp);
    if (!Number.isFinite(at) || at >= startedAt) continue;
    if (Number.isInteger(record.ownerPid) && isAlive(record.ownerPid)) continue;
    await sink.write(outcomeLine(record, { outcome: "interrupted_by_restart" }));
    written++;
  }
  return { written };
}

// Test hook: forget which paths were recovered in this process.
export function resetRecoveryForTests() { recovered.clear(); }
