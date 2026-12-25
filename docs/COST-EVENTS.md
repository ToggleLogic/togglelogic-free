<!--
ToggleLogic (Free Tier) — cost event subscription contract.
(c) 2026 Motherboard, Inc. Source-available under the ToggleLogic Free-Tier
License (see LICENSE); all rights reserved.
PATENT PENDING.
-->

# Cost visibility events

With `features.costVisibility.enabled`, hosts can subscribe by tailing
`~/.openclaw/logs/togglelogic-events.jsonl`. Configure another destination with
`costVisibility.events.path` and rotation with `costVisibility.events.rotateSizeMb`
(default 50). Paths respect the active OpenClaw state directory. Writes append
JSON lines; rotation retains five older files, just like the cost log. Subscribers
must follow file rotation. Longer retention is the host's responsibility.

Every row has `schema: "togglelogic.event.v1"`, UTC ISO `ts`, `event`, `deploymentId`,
`costCenter`, and `requestId` (null when routing correlation is unavailable).
Events also go to the plugin audit sink when audit logging is enabled, with the
same event name and event row in `details`. No provider error bodies, credential
fields, billing account IDs, or endpoint URLs are copied into either event sink.

- `model_unpriced`: `provider`, `model`, `resolvedRef`, and `reason`
  (`no-price-in-source` or `outside-price-coverage`). First unpriced remote call per resolved reference per
  UTC day, scoped to deployment attribution.
- `usage_missing`: `provider`, `model`, `resolvedRef`, and `calls`. First call
  with a known price but missing, invalid, or all-zero usage per resolved reference
  per UTC hour. `calls` is 1 at that immediate emission, not the eventual burst
  size. The cost ledger and summary retain every call. This event indicates
  incomplete usage evidence; it does not diagnose a billing refusal.

- `provider_unavailable`: a provider refused the account and is not eligible
  until `cooldownUntil` (epoch milliseconds). Fields: `provider`, `reason`
  (`payment_required`, `credits_depleted`, `billing_disabled` or, from
  2.7.1-rc.2, `auth_refused`), `refusalClass` (`billing` or `auth`), the refused
  `model`, `since` and `cooldownUntil`. Emitted once per refusal, not per
  failed call. The state is kept in `routing.refusalStatePath` across restarts.
- `provider_available`: the provider is eligible again before its cooldown
  ended. `reason` is `successful_call` (a call to it succeeded) or
  `operator_clear` (`togglelogic-cost providers --clear <provider>`).
- `fallback_unresolved`: no fallback could be chosen. `reason` is
  `no_available_fallback`, `routing_hook_error` or, from 2.7.1-rc.2,
  `all_candidates_refused`, which also lists `refusedProviders` (`provider`,
  `reason`, `refusalClass`, `until` as UTC ISO).

- `audit_write_failed` (2.1.5): the audit log cannot be written. Fields:
  `failedCount` (records not written in the current failure window),
  `sinceLastReport`, `firstFailureAt`, `lastFailureAt`, and `errorCode` (an
  error code such as `ENOSPC`; never a path or error text). Written to this
  events file only, never to the audit sink, at most once a minute while
  failures continue, with cumulative counts. Not deduplicated. `requestId` is
  null with `requestIdReason: "audit-sink"`. Emitted whether or not cost
  visibility is enabled. The audit log itself records the gap with an
  `audit.write.recovered` record once writes succeed.

Suppression is serialized within an observer and restored on restart from the
retained event files. Independent processes must use separate event paths;
there is no cross-process lock. Removing or rotating out all records of an event
also removes its persisted suppression. File failures are reported to the host
logger; observation never changes the model call's outcome.

`costVisibility.localProviders` defaults to `ollama`, `lmstudio`, `llamacpp`, and
`vllm-local`. An explicit array replaces that list. A serving provider is also
local when its host configuration at `models.providers.<provider>.baseUrl` has
hostname `localhost`, `127.0.0.1`, or `::1`. Loopback checks parse the URL; they do
not accept a remote hostname merely containing a loopback name. Unpriced local
calls stay in the ledger and summary but do not emit `model_unpriced`.

`costVisibility.remoteProviders` (2.6.1) names hosted, paid providers that a
deployment may reach through a local endpoint, such as a relay on a
loopback address. A provider named there is never local: it is priced through
the normal price registry whatever its `baseUrl`. The default is
`amazon-bedrock`; an explicit array replaces it, and an empty array restores the
loopback rule for every provider. The loopback rule is unchanged for providers
not named there.
`usage_missing` is emitted for priced models regardless of locality.

Daily summaries use UTC boundaries and three separate buckets: priced dollar
subtotal, unpriced calls (no price available), and usage-missing calls (priced
model, no usable usage reported). Neither incomplete bucket is counted as zero
spend. Human summaries show dollars and call counts, with no coverage upsell.
