<!--
ToggleLogic (Free Tier) — ledger fields, offline exports, and budget events.
(c) 2026 Motherboard, Inc. Source-available under the ToggleLogic Free-Tier
License (see LICENSE); all rights reserved.
PATENT PENDING.
-->

# Cost ledger and exports

Every new `kind: "call"` row records deployment and cost-center attribution,
serving provider, model, resolved reference, lineage, usage/cache counts, estimated
`costUsd` (or null), `priceSource`, `priceVersion`, `unpriced`, `usageMissing`,
`requestId` (or null), `billable`, `invoiceEligible`, and `invoiceEligibleReason`.
Unknown fields have explicit nulls; missing spend is never converted into zero.
Summary rows are aggregates rather than calls and are excluded from exports and
budget calculations.

Lineage derivation is shared by the ledger and fallback resolver in
`src/routing/lineage.js`. It requires a qualified `provider/model` reference and
removes numeric version/date components introduced by a hyphen, underscore,
colon, or at-sign, including **mid-name** components. Dots join numeric parts
within a whole version group; they never start a group. Components may start
with `v`; attached dotted names such as `ollama/qwen2.5:7b` and size labels
such as `70b` remain literal.
Thus `google/gemini-3.5-flash` becomes `google/gemini-flash`,
`anthropic/claude-haiku-4-5` becomes `anthropic/claude-haiku`,
`openai/gpt-5.5` becomes `openai/gpt`, and `xai/grok-4.3` becomes `xai/grok`.
`example/model-2-fast` becomes `example/model-fast`. A trailing moving alias
(`-latest`, `_latest`, `:latest` or `@latest`) is removed first, so
`google/gemini-flash-latest` also becomes `google/gemini-flash`. A bare, invalid, or
numeric-only model yields `lineage: null` with a `lineageReason`. This syntactic
rule neither consults nor implements any private family resolver. Existing
persisted lineage values are not rewritten; new rows use this shared rule.

`priceVersion` identifies the actual price data: the pricing cache's `fetchedAt`
for Models.dev, or `sha256:<digest>` of the exact override, local price table, or
bundled fallback file bytes. `priceSource` is `models.dev`, `override`,
`local-fallback`, `local-dated`, or `bundled`. Stale-cache use retains the original fetch timestamp. Unpriced rows
have null provenance when no price resolved. A priced model with missing usage
still retains the price provenance even though its cost is null.

A call is priced at the time it was made. A `local-dated` price is a row of the
local price table with a `from`/`until` window (UTC; `from` inclusive, `until`
exclusive): a price the provider publishes for a limited period that the live
feed does not carry (for example an introductory price, when the feed lists only
the later one). Inside its window it wins over the live feed; a deployment
override still wins over it; outside its window it is not used at all. Such rows
also record `priceValidFrom` and `priceValidUntil`. Routing estimates do not use
dated prices.

When the host reports that the provider answered with a different model than the
one requested (a provider that serves a retired or aliased model name with its
successor), the call is priced at the model that was served. The row then records
`servedModel` and, when that model had a price, `pricedRef`; `resolvedRef` and
`lineage` stay the requested model. A dated snapshot of the requested model
(`-20251001`, `-2026-03-05`) is the same model and changes nothing.

Usage buckets are disjoint: `inputTok` is input that was not read from cache,
`cacheReadTok` and `cacheWriteTok` are the cached parts, each priced once at its
own rate. For a provider that reports cached tokens inside its prompt count, the
host passes input as prompt minus cached.

`costVisibility.attribution.billable` defaults to true. A call is billable only
when a price and usable usage exist and the deployment has not disabled billing.
By default, public-rate estimates have `invoiceEligible: false`, even if
billable. A deployment owner can opt in with
`costVisibility.attribution.invoiceEstimates: true` (default false): billable
rows are then written with `invoiceEligible: true`, and their
`invoiceEligibleReason` stays `public-rate-estimate` so every reader can see the
basis. Unpriced, usage-missing and non-billable rows are never eligible. The
reason precedence is `unpriced`, `usage-missing`, `not-billable-deployment`, then
`public-rate-estimate`; a reconciled row has reason `null`. Exports preserve the
eligibility recorded in the ledger while the row is billable, and never promote
a row themselves.

## Offline monthly export

Run the packaged command (or `node bin/togglelogic-cost.js` from source):

```sh
togglelogic-cost export --month YYYY-MM --format json --ledger /path/to/cost.jsonl
togglelogic-cost export --month YYYY-MM --format csv --out /path/to/new-export.csv
```

JSON is the default format. The default ledger is
`~/.openclaw/logs/togglelogic-cost.jsonl`, respecting `OPENCLAW_STATE_DIR`.
Use `--ledger` for a custom cost-log destination. Export reads the current ledger
and numbered rotations in the same directory, without network access or changing
the ledger. `--out` creates a new private file and refuses to overwrite an
existing file. Without `--out`, output goes to stdout.

The output header states the UTC month, inclusive start and exclusive end,
estimate basis, incomplete-data status, and reader diagnostics. JSON contains
`rows`, `rollup`, and `totals`. CSV contains three labeled tables: rows, attribution
rollup, and totals. Dollar totals are calculated at the ledger's micro-dollar
precision. Rollups group by deployment ID, serving provider, and lineage and
include calls, priced dollars, unpriced calls, usage-missing calls, and billable
dollars. No summary rows are counted. CSV strings are quoted and formula-leading
cells are neutralized.

Older rows without the new fields are normalized for export. Missing price
provenance stays null; lineage is derived using the rule above. A legacy priced
call without a `billable` field uses the default true; an explicit false is
preserved. This is an attribution assumption, not invoice eligibility. Corrupt
lines or invalid timestamps are counted in diagnostics and mark the report
incomplete. Missing ledgers also produce an explicitly incomplete report.
Totals cover retained files only: export cannot recover rotations already removed.
For a stable financial review, export a snapshot rather than a rotating live file.

## Monthly budget awareness

Set `costVisibility.budgets.monthlyUsd` to a positive dollar limit. With no valid
limit, budget tracking is disabled. `thresholdsPct` defaults to `[50, 80, 100]`;
a configured array replaces it. Thresholds must be positive finite numbers;
duplicates are removed and the values sorted.

Budget tracking rebuilds priced month-to-date spend for the current deployment
from the ledger and numbered rotations at startup. It includes non-billable
calls because they still represent spend. Ledger appends queue behind replay,
so a call arriving during startup is counted once. Replay, writes, and event
emission run in the background; the `llm_output` handler does not await them.

A crossing emits `budget_threshold_crossed` through the event and audit streams:
`month`, `thresholdPct`, `monthlyUsd`, `spentUsd`, `unpricedCalls`,
`usageMissingCalls`, and `historyIncomplete`. The two missing-cost counts are
always present, including when zero. A disabled/unreadable ledger or corrupt
history raises a host warning and flags the event as incomplete. A priced
subtotal never represents unpriced or missing-usage spend.

Each threshold emits once per deployment per UTC month; startup can emit a
previously unrecorded crossing. Suppression survives restarts through retained
event records, including the previous month's records for late completions.
Changing a limit or cost center does not reset a threshold already emitted in
that month. A new month starts a new total. Preserve ledger and event history
for the entire accounting period: rotation expiry or manual deletion loses
history. Independent processes must use separate paths; no cross-process writer
lock or provider-invoice reconciliation is performed here.

## Routing record outcome and cost-row request ids (2.4.0-rc.6)

A routing record is written when the decision is made, with `outcome: "pending"`
unless it is already settled. One later line (`kind: "routing_outcome"`, same
`requestId`), written to the sibling outcomes file (`<name>-outcomes<ext>`, never to
the routing log), carries its single outcome: `model_call`, `no_model_call`,
`superseded`, `handled_without_model`, `unsettled_at_ceiling`, or
`interrupted_by_restart` (still pending when the process stopped). Readers merge the two files by `requestId`; a missing outcomes file means no outcomes yet.
From 2.7.1-rc.2 a routing record carries `ownerPid`, the process that made the
decision. `interrupted_by_restart` is written only by the gateway when it starts,
and never for a record whose owning process is still alive.

A routing record may also carry `skipped_refused_provider` (2.7.1-rc.2): each
model skipped because its provider refused the account, with `ref`, `provider`,
`reason`, `refusalClass`, `until` (UTC ISO) and `stage` (`selected` — the model
the decision would have used, with its `source` — or `host_fallback_chain`), and
`fallbacksReturned`, the host fallback chain handed back without them.

The host reports a model call once per run attempt, when the attempt ends, so
one call can be reported long after its decision (2.5.0-rc.3). A decision that
its run can still reach waits: it settles `model_call` when its cost row
arrives, `no_model_call` (`settleReason: "run_ended"`) a short grace after its
run's final reply, and `unsettled_at_ceiling` (`settleReason: "settle_ceiling"`)
after `routing.settleCeilingMinutes` (default 120) if neither happens. A turn
can be answered without its own run calling a model, by a skill or sub-agent
child run whose output is sent as the reply (2.6.0): the final reply then also
ends, after the same grace, the waiting decisions of its session whose run never
started a model attempt (`llm_input`), as `no_model_call` / `run_ended`. A run
that has started an attempt is live and is not ended by another run's reply. A
run that fails before any model call (the host refuses it, e.g. its credentials
cannot serve the model) sends no reply and no call row: when the host reports the
run error (an agent end with an error, or a scheduled run that finished in
error), its waiting decisions whose run never started a model attempt settle
`no_model_call` (`settleReason: "run_error"`) after the same grace, not at the
ceiling (2.7.0-rc.2). The agent-end signal is observed only on OpenClaw hosts
that report 2026.11.10 or later (2.7.0-rc.3); on older hosts an interactive run
that fails before any model call settles at the ceiling, while a scheduled run
still settles `run_error`. A decision
no turn identity leads to any more settles `no_model_call` after the settle
window, as before. A model call that reaches a decision already settled (a host
retry inside the same run, or the call of a repeat prompt that duplicate
suppression passed through) gets its own routing record: the same routing, a new
`requestId`, `duplicateOf` naming the first decision, settled `model_call`. Its
cost row carries that new id and `duplicateOf`. So every `model_call` outcome has
exactly one cost row and every cost row with an id has exactly one `model_call`
outcome.

A cost row's
`requestId` is the routing decision that routed the call. When it is null,
`requestIdReason` says why: `turn-identity-unavailable` (the host output carried
no turn identity), `routing-hook-not-invoked` (no routing hook ran for that
identity, so the host called the model without routing it),
`routing-decision-unavailable` (a decision was made for that identity and was not
found), or `aggregate-summary`.

## Session and job tag (2.7.0-rc.1)

Each `kind: "call"` cost row and each routing record may carry two optional
keys, so spend can be grouped by the session or job that caused it:

- `sessionKind`: `main` (the agent's own session, a user-triggered run),
  `subagent` (a session key with a sub-agent segment), `cron` (a scheduled
  run: trigger `cron`, or a session key with a `cron:` segment) or `other`
  (any other host trigger, for example a heartbeat or an event). A sub-agent
  marker takes precedence over the trigger.
- `jobLabel`: for a scheduled run, the job's name when the host supplies one,
  else its job id; otherwise the agent id. At most 64 characters; control
  characters are removed. A value that looks like an address, a session key or
  a bare numeric account id is not written.

Both are read from the host's hook context only and are feature-detected: a
key is absent when the host does not supply what it needs. They are written on
call rows whose `requestId` is null too (for example
`routing-hook-not-invoked`) when the host supplies them. They never contain
message text, sender, chat or account identifiers, or the session key. The
schema stays `togglelogic.fleet-usage.v1`; the keys are additive, so readers
that ignore them see the 2.6.1 rows unchanged. The routing record carries the
same tag as its call row, and rows still join by `requestId`. The tag is not
part of the routing decision and is ignored by `togglelogic-decide replay`.
