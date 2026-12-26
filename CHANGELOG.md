# Changelog

## 2.7.1-rc.4 — 2026-12-26

Release candidate for 2.7.1. Includes the 2.7.1-rc.3, rc.2 and rc.1 changes
below.

### Fixed

- Cost rows overstated spend for a provider that answers a retired model name
  with its successor and bills the successor's price. Two causes, both fixed:
  - The call was priced at the requested model. When the host reports the
    model the provider actually served, the call is now priced at that model;
    the row records `servedModel` and `pricedRef` (only when they differ from
    the requested model; other rows keep their exact shape).
  - The live price feed listed only a later price for a model whose provider
    publishes a lower price until a stated date. The local price table now
    accepts dated rows (`from`/`until`); inside the window a dated row wins over
    the live feed for cost recording, and the row records `priceSource:
    "local-dated"`, `priceValidFrom` and `priceValidUntil`. A deployment
    override still wins. Outside the window the row is not used. Routing
    estimates are unchanged.
  - Price table 2026-12-26.1 adds two dated rows taken from the provider's
    published price page.
- Cache tokens were not double counted and are unchanged: `inputTok` excludes
  cached input, and each bucket is priced once. A test now pins this for a
  provider that reports cached tokens inside its prompt count.

### Documentation

- docs/COST-LEDGER.md: call-time and dated prices, served-model pricing, and
  disjoint usage buckets.

## 2.7.1-rc.3 — 2026-12-25

Release candidate for 2.7.1. Supersedes 2.7.1-rc.2 and includes its changes
and the 2.7.1-rc.1 changes below.

### Fixed

- A further refusal from a provider that is already ineligible now extends its
  cooldown from that latest refusal (persisted; no second
  `provider_unavailable` event). In 2.7.1-rc.2 the cooldown always ran from the
  first refusal, so a provider that kept refusing — for example to calls that
  do not pass through routing — became eligible again after
  `routing.refusalCooldownMinutes`, and the next turn after that, or after a
  restart past that point, tried it again.

## 2.7.1-rc.2 — 2026-12-25

Release candidate for 2.7.1. Includes the 2.7.1-rc.1 changes below.

### Fixed

- A provider that refuses the account is now skipped at once and stays
  skipped. Before, a billing refusal paused the provider for 30 minutes in
  memory only: the pause was lost on a restart, it applied only to the next
  decision, and authentication refusals did not pause the provider at all.
  - Refusal classes. **billing**: HTTP 402, or error text that says the
    account's credits, prepayment, quota or billing are used up or disabled —
    including such an answer that a host labels as a rate limit (HTTP 429 or a
    "resource exhausted" status with credit or prepayment wording).
    **auth**: HTTP 401, or HTTP 403 about the credential (invalid, expired or
    revoked key; unauthenticated). A 403 about region, plan or model access is
    not an auth refusal. A plain rate limit (429 without billing wording) is
    not a refusal and stays retryable, as before.
  - On a refusal the provider, and the model that was refused, are ineligible
    for `routing.refusalCooldownMinutes` (default 360). The state is written
    atomically to `routing.refusalStatePath` (default
    `~/.openclaw/togglelogic/provider-refusals.json`) and read at load, so it
    survives a gateway restart. It clears early when a call to that provider
    succeeds, or when an operator runs
    `togglelogic-cost providers --clear <provider>`;
    `togglelogic-cost providers` lists refused providers and their until-times.
  - `provider_unavailable` now also carries `refusalClass` and the refused
    `model`; `provider_available` carries `reason` (`successful_call` or
    `operator_clear`). New reason `auth_refused`.
- A refused provider is skipped on every decision path: owner pins, the
  owner's own model pick, a requested model (including the host's next
  fallback candidate), configured routes and work classes, and an Intelligence
  choice. Each skipped model is listed in the routing record under
  `skipped_refused_provider` (`ref`, `provider`, `reason`, `refusalClass`,
  `until`, `stage`). The owner's own pick and a requested model on a refused
  provider now fail over (before, they were kept and only marked
  `userSelectionConflict`); the record names the pick in `refusedSelection`.
- The host's fallback chain is returned without refused providers
  (`fallbacksOverride`), and the returned chain is recorded as
  `fallbacksReturned`. When nothing is refused the chain is not touched.
- When every candidate's provider has refused the account, the decision fails
  loudly: reason `all_candidates_refused`, an error-level log line naming each
  refused provider and its until-time, a failure audit record and a
  `fallback_unresolved` event listing them. No other model is chosen.
- ToggleLogic Intelligence receives the refused providers as an optional,
  read-only `refusedProviders` field (a layer that predates it ignores it);
  Free still fails over any choice on a refused provider.
- The startup sweep that marks a still-pending routing record
  `interrupted_by_restart` now runs only in the gateway (on `gateway_start`),
  never in a command-line process that loads plugins, and never marks a record
  whose owning process is still alive. Routing records now carry `ownerPid`.
  Before, a command-line process could mark the running gateway's in-flight
  decision as interrupted.

### Changed

- `costVisibility.providerCooldownMinutes` is no longer used; refusals use
  `routing.refusalCooldownMinutes`. The old key is still accepted.
- Tests run with a temporary home and state directory, so a test run never
  reads or writes an operator's state.

### Known limit

- On the turn where a refusal is first seen, the host may still retry the same
  model before it moves to its next candidate; a plugin is not consulted
  between those retries. The host's own retry setting bounds that time.

## 2.7.1-rc.1 — 2026-12-19

Release candidate for 2.7.1.

### Added

- Two optional, read-only fields for ToggleLogic Intelligence on each turn
  (seam ABI 1.1, a backward-compatible minor bump of seam ABI 1):
  - `turnInput`: the turn's input modalities (`text`, `image`, `audio`,
    `video`, `file`), derived from the host event's attachment list. A turn
    with a prompt and no attachments is `text`. The value is `unknown` only
    when the host sends neither a prompt nor an attachment list. Prompt text is
    never inspected.
  - `hostAllowedModels`: the models the host will accept for the run — the
    run's agent allow-list, else the default allow-list, else every model the
    configured providers declare — with the input, reasoning and token limits
    the host's own model definition declares.
- The detector reports an Intelligence layer's seam ABI minor
  (`seam_abi_minor` in its release manifest, informational). A layer of any
  minor under seam ABI 1 is accepted, so an older layer keeps working with
  this release and a newer layer keeps working with older releases; a layer
  that predates the fields ignores them.

### Unchanged

- Without ToggleLogic Intelligence, routing is unchanged: the new fields are
  built only when the Intelligence layer is asked to choose.
- Owner pins, request selection, the provider/credential rule and the image
  guard still apply to every choice Intelligence returns.

## 2.7.0 — 2026-12-19

Final release of 2.7.0: the 2.7.0-rc.3 code. No code change from 2.7.0-rc.3.
2.7.0 also includes the 2.7.0-rc.1 and 2.7.0-rc.2 changes listed below.

### Fixed

- The run-error signal no longer produces host error lines on OpenClaw hosts before 2026.11.10.
  On those hosts a plugin's invocation scope can already be closed when the
  host delivers the end-of-run hook (`agent_end`), and the host fails the call
  before the plugin's handler runs, logging an error for each turn. ToggleLogic
  now observes `agent_end` only on hosts that report OpenClaw 2026.11.10 or
  later. On older hosts, or a host that does not report its version, it logs
  one startup info line with the reason and does not register the hook. The
  handler only records the signal and returns; it never waits on anything,
  and a failure inside it is logged at debug level.

### Known limitation

- On OpenClaw hosts before 2026.11.10, an interactive run that fails before
  any model call is not reported to ToggleLogic. Its decision settles at the
  settle ceiling (`unsettled_at_ceiling`), as in 2.7.0-rc.1. A scheduled run
  that fails before any model call still settles `no_model_call` with
  `settleReason: "run_error"`, from the host's scheduled-run event.

### Changed

- README: a section on ToggleLogic Intelligence, the separately licensed
  decision layer.

## 2.7.0-rc.3 — 2026-12-17

Third release candidate for 2.7.0, built on 2.7.0-rc.2. Routing decisions are
unchanged.

### Fixed

- The run-error signal no longer produces host error lines on OpenClaw hosts before 2026.11.10.
  On those hosts a plugin's invocation scope can already be closed when the
  host delivers the end-of-run hook (`agent_end`), and the host fails the call
  before the plugin's handler runs, logging an error for each turn. ToggleLogic
  now observes `agent_end` only on hosts that report OpenClaw 2026.11.10 or
  later. On older hosts, or a host that does not report its version, it logs
  one startup info line with the reason and does not register the hook. The
  handler only records the signal and returns; it never waits on anything,
  and a failure inside it is logged at debug level.

### Known limitation

- On OpenClaw hosts before 2026.11.10, an interactive run that fails before
  any model call is not reported to ToggleLogic. Its decision settles at the
  settle ceiling (`unsettled_at_ceiling`), as in 2.7.0-rc.1. A scheduled run
  that fails before any model call still settles `no_model_call` with
  `settleReason: "run_error"`, from the host's scheduled-run event.

### Changed

- README: a section on ToggleLogic Intelligence, the separately licensed
  decision layer.

## 2.7.0-rc.2 — 2026-12-17

Second release candidate for 2.7.0, built on 2.7.0-rc.1.

### Fixed

- A work class or engine choice never switches a run to a provider its credentials can't use, and never overrides a model chosen explicitly for the run.
  When the run's credentials are bound to one provider (an auth profile the
  host names for the run or the user locked on the session, or a scheduled
  run, whose own inference account the hook context does not show) and the
  work class member or Intelligence choice is another provider, the run keeps
  its requested model. The record says why
  (`work_class_skipped_auth_profile` / `intelligence_skipped_auth_profile`,
  or `..._skipped_explicit_model` when the host marks the model as chosen for
  the run) and keeps the skipped choice in `selectionDetails.skipped`. A
  member on the same provider is unaffected; owner pins still skip scheduled
  runs as before. Previously such a scheduled run was refused by the host
  before any model call.
- A run that fails before any model call settles as no_model_call instead of waiting for the settle ceiling.
  When the host reports the run error (an agent end with an error, or a
  scheduled run that finished in error), its waiting decisions whose run never
  started a model attempt settle `no_model_call` with
  `settleReason: "run_error"` after the usual grace. A run that started a
  model attempt is never settled this way. See `docs/COST-LEDGER.md`.

### Changed

- CI: pushes no longer run the hosted macOS job; it runs on pull requests
  and manual dispatch only. A hosted macOS job that never got a runner was
  cancelled, and a cancelled job failed the run even with continue-on-error.
  Push runs are ubuntu (node 24 and 26), the host-compat matrix and
  non-blocking Windows. macOS stays release-gating through the local macOS
  `npm run quality` run before every tag. No plugin code changed.

## 2.7.0-rc.1 — 2026-12-15

First release candidate for 2.7.0, built on 2.6.1. Routing decisions are
unchanged.

### Added

- **Optional `sessionKind` and `jobLabel` on cost rows and routing records.**
  Each `kind: "call"` cost row and each routing record can now say what kind
  of session made the call (`sessionKind`: `main`, `subagent`, `cron` or
  `other`) and name the job (`jobLabel`: a scheduled job's name, else its job
  id, or the agent id; at most 64 characters). Both are read from the host's
  hook context (the run trigger, the shape of the session key and its
  sub-agent marker, the job id and the agent id) and are written only when the
  host supplies them, including on cost rows with no routing request id. They
  never contain message text, sender or account identifiers, or the session
  key. The cost log schema stays `togglelogic.fleet-usage.v1`: the two keys are
  optional and readers that do not know them are unaffected. See
  `docs/COST-LEDGER.md`.

## 2.6.1 — 2026-12-15

Final release of 2.6.1: the 2.6.1-rc.3 code. No code change from 2.6.1-rc.3.
2.6.1 supersedes 2.6.0.

### Changed

- Uses the host's async session accessor
  (`runtime.agent.session.getSessionEntryAsync`) when available; the
  synchronous accessor is used only on OpenClaw before 2026.10.5. Ready for
  OpenClaw releases that remove the synchronous one. No behaviour change.

### Fixed

- **A hosted provider reached through a local endpoint can be marked remote
  and is priced as a paid engine.** A provider listed in the new
  `costVisibility.remoteProviders` setting is priced through the normal price
  registry even when its `models.providers.<provider>.baseUrl` is a loopback
  address (for example a local relay). The default list is `amazon-bedrock`;
  an explicit array replaces it, and `[]` restores the previous behaviour.
  Local models stay zero cost: Ollama, LM Studio and other local engines that
  are not listed keep the loopback rule.
- **Amazon Bedrock cache-write tokens are priced at AWS's published
  cache-write rate.** The versioned local price table carries both Ergo
  inference profiles with their input, output, cache-read and cache-write
  rates, so they stay priced when the live catalog has no row for them.
- **One routing record per turn.** A turn with an explicit model choice (or
  an owner pin) no longer writes a second, orphan routing record on hosts that
  run the reply-claim hook after the model hook. A turn has one routing
  record, one outcome and one cost row.

## 2.6.1-rc.3 — 2026-12-14

Third release candidate for 2.6.1; supersedes 2.6.1-rc.2. Includes every
2.6.1 change so far.

### Fixed

- **A hosted provider reached through a local endpoint is priced as remote.**
  A provider listed in the new `costVisibility.remoteProviders` setting is
  priced through the normal price registry even when its
  `models.providers.<provider>.baseUrl` is a loopback address (for example a
  local relay). Before, such a call was booked as a zero-cost local
  call. The default list is `amazon-bedrock`; an explicit array replaces it,
  and `[]` restores the previous behaviour. The loopback rule is unchanged for
  every provider not listed: Ollama, LM Studio and other local engines stay
  zero cost. Amazon Bedrock is still priced per inference profile.
- **Cache-write tokens on Amazon Ergo are priced at the provider's published
  cache-write rate.** The versioned local price table now carries both Ergo
  inference profiles with their input, output, cache-read and cache-write
  rates, taken from the provider's own pricing page, so they stay priced when
  the live catalog has no row for them.
- **One turn, one routing record.** On hosts that run the reply-claim hook
  after the model hook of the same run, the reply-claim check wrote a second
  routing record for the turn. When the turn had an explicit model choice
  (or an owner pin), that record never got a model call and was settled
  `no_model_call` a minute later. The check now writes no record when the
  run's model hook has already decided, so a turn has one routing record,
  one outcome and one cost row. Older hosts, which run the reply-claim hook
  first, are unchanged.

### Changed

- Uses the host's async session accessor
  (`runtime.agent.session.getSessionEntryAsync`) when available; older hosts
  (before OpenClaw 2026.10.5) keep the synchronous one. No behaviour change.
  (From 2.6.1-rc.2.)

## 2.6.1-rc.2 — 2026-12-13

Second release candidate for 2.6.1; supersedes 2.6.1-rc.1.

### Changed

- Uses the host's async session accessor
  (`runtime.agent.session.getSessionEntryAsync`) when available; older hosts
  (before OpenClaw 2026.10.5) keep the synchronous one. No behaviour change.

## 2.6.1-rc.1 — 2026-12-13

First release candidate for 2.6.1.

### Changed

- No longer uses the deprecated `runtime.agent.session.getSessionEntry`
  (removed in OpenClaw 2027.x); behaviour unchanged. Session pins are read
  through `runtime.agent.session.getSessionEntryAsync`, available from
  OpenClaw 2026.11.4. A host without it falls back to the legacy session
  file, as before.

## 2.6.0 — 2026-12-12

Final release of 2.6.0: the 2.6.0-rc.2 code. No code change from 2.6.0-rc.2.
2.6.0 supersedes 2.5.0 (there is no separate 2.5.x).

### Added

- **`workClasses`, `capabilities` and `familyLatencyMs` in the plugin's config
  schema**, so work-class routing is usable: a host can now set them, and a
  turn whose host task label names a work class routes to the first member of
  its `route` that resolves, is reachable and fits.
- **Amazon Bedrock pricing**, including Ergo inference profiles: each
  inference-profile id is priced under its own Models.dev row.
- **Image guard**: an image turn is never routed to a model that takes text
  only.

### Changed

- `-latest` aliases (`_latest`, `:latest`, `@latest`) map to their lineage.
- Amazon Bedrock geography prefixes (`global.`, `us.`, `eu.`, `apac.`, ...)
  share one lineage per model.
- Listing icon re-centred so the full logo shows.
- CI matrix: quality runs on `main`, `release/**` and `v*` tags and on pull
  requests, with one macOS and one Windows job; hosted macOS reports but does
  not block, and macOS gates releases through a local `npm run quality`.

### Fixed

- A decision whose turn is answered by a skill or sub-agent child run settles no_model_call when the reply is sent, instead of waiting for the settle ceiling (also affected 2.5.0).

## 2.6.0-rc.2 — 2026-12-11

Second release candidate for 2.6.0. Everything below ships in 2.6.0, which
supersedes 2.5.0 (there is no separate 2.5.x).

### Fixed

- A decision whose turn is answered by a skill or sub-agent child run settles no_model_call when the reply is sent, instead of waiting for the settle ceiling (also affected 2.5.0).
  The final reply of a turn now also ends, after the usual grace, the waiting
  decisions of its session whose own run never started a model attempt
  (`llm_input`); they settle `no_model_call` with `settleReason: "run_ended"`.
  A run that has started a model attempt is still settled only by its own call
  row, its own final reply or the ceiling, so a long call is never pre-settled.
  A waiting decision's turn identity is no longer kept past the settle ceiling.

### Changed

- Listing icon re-centred so the full logo shows. `assets/icon.png` now
  holds the whole cube stack, centred with a 12% margin on every side, so
  listing tiles with rounded corners no longer cut off the lower-right cube.
- CI: the quality workflow runs on pushes to `main`, `release/**` and `v*`
  tags, and on pull requests; other branches are skipped. Each run asks for
  one macOS job (node 26) and one Windows job (node 24) instead of two each,
  because a hosted macOS job that never got a runner was cancelled and failed
  the run. Ubuntu (node 24 and 26) and the host-compat matrix are unchanged.
  No plugin code changed.
- CI: the hosted macOS job no longer blocks a quality run (it reports, like
  Windows), because a hosted macOS runner is often not acquired and the
  cancelled job turned the run red. macOS stays release-gating through the
  local macOS `npm run quality` run before every tag. No plugin code changed.

## 2.6.0-rc.1 — 2026-12-10

Release candidate for 2.6.0, built on 2.5.0. Work classes can now be set
in the plugin config, Amazon Bedrock calls are priced, and an image turn is
never routed to a model that takes text only. A turn without a task label and
without images routes as in 2.5.0.

### Added

- **`workClasses`, `capabilities` and `familyLatencyMs` are declared in the
  plugin's config schema.** The routing code has read them since 2.4.0, but the
  schema rejected them, so a host could not set them. A turn whose host task
  label names a work class routes to the first member of its `route`
  (`family:<lineage>` or `provider/model`) that resolves, is reachable, has every
  `requires` token and fits `latencyBudgetMs`; otherwise it passes through loudly
  as `work_class_floor_unmet`. Owner pins, the owner's own `/model` pick and the
  scheduled-run pin skip keep their precedence over a work class.
- **Amazon Bedrock pricing.** `amazon-bedrock` joins the curated providers.
  Bedrock sells one model under several inference-profile ids (`global.`,
  `us.`, ...) at different rates, so a Bedrock ref is looked up first under a
  provider-qualified key that keeps the full id, and each profile gets its own
  Models.dev row. Prices for every other provider resolve as before.
- **Image guard.** When a turn has an image attachment (host attachment kind
  `image`, or an `image/*` mime type), ToggleLogic does not route it to a model
  whose metadata lists no image input. Metadata comes from the host's model
  definition (`input`), else from the Models.dev `modalities.input` already
  loaded for pricing (read from memory, or from the local price cache at
  startup; never fetched on the routing path). Unknown metadata is not treated
  as text-only.
  - A work class skips such a member (`excluded` reason `text_only_model`) and
    tries the next one.
  - An owner pin to such a model is not applied to that turn (pins block
    reason `text_only_model`); the turn continues down the decision order.
  - Any other routed result becomes a loud passthrough with the new reason
    `image_guard_text_only`, a failure audit event and an operator warning. The
    record names the model it would have used (`blockedRef`).
  - The owner's own `/model` pick and a request selection are not routed by
    ToggleLogic and are left as they are.

### Changed

- **Lineage: a trailing `-latest` alias joins its lineage.**
  `google/gemini-flash-latest` now derives `google/gemini-flash` (also `_latest`,
  `:latest`, `@latest`). A family resolves to a concrete release over the alias
  when their release dates tie. Prices still come from Models.dev.
- **Lineage: Amazon Bedrock inference profiles of one model share a lineage.**
  The geography prefix of a Bedrock inference-profile id (`global.`, `us.`,
  `eu.`, `apac.`, ...) is dropped, so `amazon-bedrock/global.amazon.ergo-1.0`
  and `amazon-bedrock/us.amazon.ergo-1.0` both derive
  `amazon-bedrock/amazon.ergo`. Price keys still keep the full profile id.
- `togglelogic-decide replay` uses the task label the routing log carries
  (`pins.labelSeen`), so labelled turns replay under work classes. Given a full
  OpenClaw config it resolves `family:` members over the host allowlist.
  `image_guard_text_only` records are not replayable (attachments are not
  logged).
- `capabilityNeeds` on a routing record now also reports `vision` for an
  attachment of kind `image` without a mime type.

## 2.5.0 — 2026-12-10

Final release of 2.5.0: the 2.5.0-rc.3 code. No code change from 2.5.0-rc.3.

### Added

- **Owner pin lifetime `task` | `sticky`.** A pin may last for one task (the
  next owner run, its fallback attempts and the sub-agent runs it starts) or
  stay until changed. `ownerOverride.defaultPinLifetime` (default `"sticky"`)
  decides pins that carry no lifetime, so existing deployments keep today's
  behaviour.
- **Release audit and consumer notify.** ToggleLogic never edits the pin file.
  Each release is recorded in its own state file, written as one
  `owner_pin_released` audit event (`task_complete`, `task_failed` or `lapsed`),
  and, when the owner-override ask is enabled, sent once to the ask consumer
  with `reason: "pin_released"`.
- **Owner pins are skipped on scheduled runs.** A scheduled (cron) run never
  takes an owner pin and never takes or consumes a task pin.

### Fixed

- **An owner pin yields on fallback candidates.** The pin applies to a run's
  first model attempt; the host's fallback candidates run as themselves, with
  reason `owner_pin_yielded_fallback`. This fixes the 2.4.2 known issue.
- **Long runs are no longer pre-settled before their model calls finish.** A
  decision its run can still reach settles `model_call` when its cost row
  arrives, `no_model_call` two minutes after the run's final reply, or
  `unsettled_at_ceiling` after `routing.settleCeilingMinutes` (default 120).
- **Each suppressed-duplicate model call gets its own routing record.** A
  further model call on an already-settled decision gets its own record (new
  `requestId`, `duplicateOf` the first decision) and its own `model_call`
  outcome, so two cost rows never share one `requestId`.

See the 2.5.0-rc.1, rc.2 and rc.3 entries below for details.

## 2.5.0-rc.3 — 2026-12-09

Release candidate for 2.5.0: 2.5.0-rc.2 plus one fix to routing outcomes for
long runs. No routing decision changes.

### Fixed

- **A decision whose run is still live is no longer settled `no_model_call`.**
  The host reports a model call once per run attempt, when the attempt ends, and
  one attempt can run for half an hour. 2.5.0-rc.2 settled a decision
  `no_model_call` ten minutes after it was made if no cost row had arrived yet.
  Now a decision that its run can still reach settles `model_call` when its cost
  row arrives, `no_model_call` two minutes after its run's final reply, or, if
  neither happens, `unsettled_at_ceiling` (`settleReason: "settle_ceiling"`)
  after `routing.settleCeilingMinutes` (new, default 120, at least 10). A
  decision no turn identity leads to any more settles after the ten-minute
  window, as before.
- **One routing record and one outcome per model call.** When a host retry in
  the same run, or the call of a repeat prompt that duplicate suppression passed
  through, makes a further model call, that call gets its own routing record
  (same routing, new `requestId`, `duplicateOf` the first decision) settled
  `model_call`, and its cost row carries the new id. Two cost rows never share
  one `requestId`. A run's correlation now stays open while the run is active,
  so its later calls are not left with a null id after an hour.

### Changed

- The routing outcomes add `unsettled_at_ceiling` and the optional
  `settleReason` field. Cost rows may carry `duplicateOf` and the
  `requestIdReason` `repeat-model-call`.
- Request correlation observes `reply_payload_sending` (kind `final`) to see a
  run end. The observer returns nothing and never changes a reply.

## 2.5.0-rc.2 — 2026-12-07

Release candidate for 2.5.0: the 2.5.0-rc.1 changes on top of 2.4.2, plus one
routing change: an owner pin yields on fallback attempts. With the default
settings pins stay sticky.

### Fixed

- **An owner pin no longer re-pins the host's fallback attempts.** The pin
  applies to a run's first model attempt. When that attempt fails and the host
  asks the routing hook again for its own fallback candidates (same run, another
  model), ToggleLogic returns no override, so each candidate runs as itself. The
  routing record has reason `owner_pin_yielded_fallback`, names the pinned model
  that failed (`failed_pinned_ref`) and the host candidate, and carries
  `ownerPinYielded`; the pins block reports the scope `not_applied` /
  `owner_pin_yielded_fallback`. A held preflight that took the pin is written
  `superseded` instead of being handed to a fallback attempt. Still one routing
  record per model call and one cost row per `model_call`. This fixes the 2.4.2
  known issue. A task pin stays bound through its run's fallback attempts and is
  released once, at the run's end.

### Changed

- The decision-response schema lists `owner_pin_yielded_fallback` as a reason
  and as a pin reason. Decision replay counts it as not replayable.

## 2.5.0-rc.1 — 2026-12-06

Release candidate for 2.5.0. Owner pins can last for one task. With the default
settings nothing changes: pins stay sticky.

### Added

- **Pin lifetime.** A pin may carry `lifetime: "task"` or `lifetime: "sticky"`.
  A task pin covers the next owner run (a `task:<label>` pin: the next run
  carrying its label), with that run's fallback attempts and the sub-agent runs
  it starts. When the run's final reply is delivered (`reply_payload_sending`,
  kind `final`), or the run ends with no reply, an error or an abort, the pin is
  released and routing returns to the normal precedence. A task pin no run takes
  within `ownerOverride.taskPinStartWindowMinutes` (default 30) lapses. An
  earlier `expires_at_ms` still wins. Sticky pins behave as before.
- **`ownerOverride.defaultPinLifetime`** (`"task"` | `"sticky"`, default
  `"sticky"`) decides pins that carry no lifetime, so existing deployments keep
  today's behaviour.
- **Release record, audit and notify.** ToggleLogic never edits the pin file. It
  records each release in its own state file (`ownerOverride.lifetimeStatePath`,
  keyed by scope and `set_at_ms`, so a new pin is not affected), writes one
  `owner_pin_released` audit event (`reason`: `task_complete`, `task_failed` or
  `lapsed`), and, when the owner-override ask is enabled, runs the ask consumer
  once with `reason: "pin_released"`. The next routing record carries
  `pinReleasedPrior` and the scope reports `not_applied` / `pin_released`.
- **Fail safe.** If ToggleLogic cannot tell whether the task finished (state
  unreadable, or the gateway restarted during the task), it releases the pin at
  the next owner run instead of keeping it, and says why in the audit event.
- `togglelogic-pin set` accepts `--lifetime task|sticky` and `--session <key>`;
  the v2 pin schema gains the optional `lifetime` and `session_key` fields.

### Changed

- The switch-back ask is not sent for a task-lifetime pin; its release notify
  replaces it.
- Scheduled runs (trigger `cron`) still never take an owner pin, and they never
  take or consume a task pin.
- The decision-response schema lists the pin reasons `owner_pin_skipped_scheduled_run`
  (added in 2.4.2-rc.1), `pin_released`, `awaiting_owner_run` and
  `bound_to_other_run`.

## 2.4.2 — 2026-12-07

Final release of 2.4.2: the 2.4.2-rc.1 code. Listing unchanged from 2.4.1.

### Fixed

- A long model call is no longer pre-settled as `no_model_call`: its routing
  decision is settled `model_call` when the call's cost row arrives, and an
  expired preflight never takes over a run's identity.
- Owner pins no longer override scheduled (cron) runs. Such a run routes as if
  no pin existed, and its routing record reports the skipped pin as
  `not_applied` with reason `owner_pin_skipped_scheduled_run`.

### Known issue

- Under an owner pin, each host fallback candidate is re-pinned to the pinned
  model, so when the pinned model is unavailable every fallback attempt fails
  the same way. Fixed in 2.5.0.

## 2.4.2-rc.1 — 2026-12-06

Release candidate for 2.4.2. Listing unchanged from 2.4.1. One routing change:
owner pins no longer apply to scheduled runs.

### Fixed

- **A long model call is no longer pre-settled as `no_model_call`.** In 2.4.1 a
  held preflight decision that was not consumed within its window was closed
  `no_model_call` at once, and it also took over its run's identity. When the
  preflight arrived after the run's model hook, the call's cost row then joined
  that closed record, and the decision that actually routed the call was closed
  `no_model_call` later. Now an expired preflight never replaces a decision
  already held for its run: that decision is settled `model_call` when the cost
  row arrives, and the preflight ends `no_model_call`. A preflight whose run has
  no other decision waits like any routing decision, from its decision time: its
  cost row settles it `model_call`; with no model call the timer settles it
  `no_model_call` (marked unconsumed) once, within the settle window plus one
  timer interval. One outcome per record, and one cost row per `model_call`.
- **Owner pins skip scheduled runs.** A run the host starts on a schedule (hook
  trigger `cron`) may fix its own inference account, which the routing hook
  cannot see, so a pin to another provider could fail the job. Owner pins of any
  scope are not applied to such runs: the turn routes exactly as if no pin
  existed (user selection, request selection, configured routes, the routing
  mode or the default). The routing record says so: the skipped scope reports
  `not_applied` with reason `owner_pin_skipped_scheduled_run` in its `pins`
  block, and the record carries `ownerPinSkipped` with the scope and pinned
  model. Pins on all other turns, and the pin file, are unchanged.

## 2.4.1 — 2026-12-06

Final release of 2.4.1: the 2.4.1-rc.1 code with a clearer listing. No routing
choice changes from 2.4.0.

### Fixed

- A held preflight decision whose model call never arrives is closed on the
  existing 60-second timer, so it gets exactly one `no_model_call` outcome within
  its settle window plus one timer interval, with no further traffic.

### Changed

- The plugin is listed as "ToggleLogic Model Routing" (plugin id unchanged),
  with a description, README opening and keywords that say what it does: model
  routing and cost control across Claude, OpenAI, Gemini and other providers.
- Added the plugin icon and the `models` catalog category.

v2.4.1-rc.2 is superseded; its fix ships as 2.4.2-rc.1.

## 2.4.1-rc.1 — 2026-12-03

Release candidate for 2.4.1. No routing choice changes from 2.4.0.

### Fixed

- **A held preflight decision whose model call never arrives is now closed on a
  timer.** In 2.4.0 it was closed only when the next routing hook ran, so on a
  quiet host the record could stay pending until the next turn or a restart. The
  existing 60-second timer now also sweeps held preflight decisions, so each one
  gets exactly one `no_model_call` outcome within its settle window plus one timer
  interval, with no further traffic. A decision that is consumed by its model call
  is unaffected, and the timer never keeps the host process alive. This removes
  the 2.4.0 known limit for held preflight decisions.

### Changed

- README opening and the package description now say plainly what the plugin
  does: it picks the model for each task, records every model call in dollars,
  never hides unpriced usage, and lets the owner pin models.
- Added the plugin icon (`assets/icon.png`), the `models` catalog category, and
  the keywords `cost-tracking`, `spend-tracking`, `llm-routing` and `audit`.

## 2.4.0 — 2026-12-03

Final release of the 2.4.0 line. It is the 2.4.0-rc.6 code with the version set to
2.4.0; no routing choice changes from 2.4.0-rc.6. The release candidates 2.4.0-rc.1
to 2.4.0-rc.6 are summarised here and kept in full below.

### Added

- **Labeled-turn routing and work-class floor (rc.1, rc.2).** A turn the host
  labels can be routed by work class: an ordered family route gated by required
  capabilities and a latency budget, local-first, with a loud
  `work_class_floor_unmet` when no eligible family meets the floor. An
  integration route hint applies only on a labeled turn, below owner `/model`,
  pins and configured routes.
- **One routing record per model call, with one outcome (rc.4 to rc.6).** Every
  routing decision is written when it is made. One outcome line per request
  settles it (`model_call`, `no_model_call`, `superseded`,
  `handled_without_model`, `interrupted_by_restart`), written to a sibling
  outcomes file (`<name>-outcomes<ext>`), so the routing log keeps exactly one
  line per decision. A decision is not lost when the gateway restarts.
- **Typed `requestIdReason` (rc.4).** A priced call with no routing decision
  carries a reason: `routing-hook-not-invoked` when the host called the model
  without routing it, `routing-decision-unavailable` when a decision was made
  and could not be found. A cost row is never left with a silent null id.
- **Local price fallback table (rc.3).** A small versioned data file prices models
  Models.dev has no usable price for. Models.dev and deployment overrides always
  win, and a model with no published price stays reported as unpriced, never zero.

### Known limits

- A preflight decision held with no model call is closed at the next routed turn
  or at restart, not when its window ends. A fix is planned for 2.4.1. Cost rows
  are not affected.
- Fail-soft records (`fallback_unresolved`) carry no `outcome` (from 2.4.0-rc.4).
  The rc.4 limit that a decision pending at an abrupt stop was not written no
  longer applies: records are written at decision time since 2.4.0-rc.5.
- The local price table holds one rate per model. A provider tier that bills long
  prompts at a higher rate is not modelled (from 2.4.0-rc.3).

## 2.4.0-rc.6 — 2026-11-28

Routing outcome lines move to their own file, so the routing log keeps exactly one
line per routing decision, as it did before 2.4.0-rc.5. No routing choice changes:
the same inputs select the same models as in 2.4.0-rc.5.

### Changed

- **New file: the routing outcomes file.** Outcome lines (`kind: "routing_outcome"`,
  one per `requestId`: `model_call`, `no_model_call`, `superseded`,
  `handled_without_model`, `interrupted_by_restart`) are written to a sibling of
  the routing log, `<name>-outcomes<ext>` (`togglelogic-routing.log` becomes
  `togglelogic-routing-outcomes.log`), and never to the routing log itself. A tool
  that reads only the routing log sees decisions and nothing else, as before.
  The file rotates with the same size limit and keeps the same rotation count.
- **The routing log keeps one line per decision, written at decision time,** with
  `outcome: "pending"` unless settled (unchanged from 2.4.0-rc.5).
- **Readers merge the two files by `requestId`.** A missing outcomes file means no
  outcomes yet and is not an error. Restart recovery reads both files and writes
  its `interrupted_by_restart` lines to the outcomes file. `togglelogic-decide
  replay` summarises the outcomes file when it exists.

### Kept from 2.4.0-rc.5 and earlier

- Records written at decision time, restart recovery, the typed reason
  `routing-hook-not-invoked`, the preflight-identity alias, and the 2.4.0-rc.3
  local price fallback table.

## 2.4.0-rc.5 — 2026-11-28

A routing record is written the moment its decision is made, and one outcome
line settles it later, so no record exists only in memory. No routing choice
changes: the same inputs select the same models as in 2.4.0-rc.4.

### Changed

- **Records are written at decision time, with `outcome: "pending"`.** 2.4.0-rc.4
  held the record of a consumed decision in memory until its model call settled
  it, so a gateway restart lost every decision still waiting. The record is now
  on disk immediately, including a preflight decision before the model hook
  consumes it.
- **One outcome line per `requestId` settles the record.** A line with
  `kind: "routing_outcome"`, the same `requestId` and one `outcome` is appended
  when the record settles: `model_call`, `no_model_call` (the settle window ended,
  or a held preflight expired, flagged `unconsumed`), `superseded` (with
  `supersededBy`), or `handled_without_model`. A decision that does not wait for a
  model call carries no pending state. Without a correlation store no record is
  marked pending.
- **A record still pending from a previous process is closed at the next start**
  with one `interrupted_by_restart` outcome line. Only records older than the
  process start are touched, and each log is recovered once per process.
- **Readers merge a record with its outcome line by `requestId`.** The first
  outcome line is terminal; a repeat is counted, not applied. `togglelogic-decide
  replay` now counts outcome lines apart from decisions instead of reporting them
  unparseable.

### Kept from 2.4.0-rc.4

- The typed reason `routing-hook-not-invoked` and the preflight-identity alias.
- The 2.4.0-rc.3 local price fallback table.

## 2.4.0-rc.4 — 2026-11-27

Every priced call now carries the id of the decision that routed it, or a typed
reason it has none, and every routing record ends with one explicit outcome. No
routing choice changes: the same inputs select the same models as in 2.4.0-rc.3.

### Fixed

- **A priced call is never left with a silent null `requestId`.** A model call
  whose turn identity no ToggleLogic routing hook ever ran for now carries
  `requestIdReason: "routing-hook-not-invoked"`: the host called the model
  without routing it. `"routing-decision-unavailable"` now means only a decision
  that was made for that identity and could not be found. The two were one
  reason before, so a bypassed call and a lost decision looked the same.
- **A preflight decision is found by the identity the host's output carries.**
  When the preflight carried a run id and the model hook carried none, the
  decision was remembered under neither the run id nor the output's identity, so
  the cost row had no id. It is now remembered under the preflight's identity as
  well.

### Added

- **Routing records end with one `outcome`, written once.** `model_call` when the
  decision's model call arrived; `no_model_call` when it never did (a held
  preflight that expired, or a decision whose settle window ended with no call);
  `superseded` when a later decision replaced a held one;
  `handled_without_model` when the turn ended with an owner-approval invitation.
  A decision is held until its call settles it, or ten minutes pass, then
  written. A pending record is written by the periodic sweep, and by `flush`.
- A routing record can therefore appear up to ten minutes after the decision
  when no model call arrives. Its `timestamp` is still the decision time.

### Known limits

- A decision still pending when the process stops abruptly is not written.
- Fail-soft records (`fallback_unresolved`) carry no `outcome`.

## 2.4.0-rc.3 — 2026-11-27

Adds a versioned local price table for models Models.dev has no usable price
for. No routing choice changes: the same inputs select the same models as in
2.4.0-rc.2.

### Added

- **Local price table (`src/usage/pricing-local-fallback.json`).** A small data
  file, not engine code. Each row names the provider page it was read from and
  the date it was read. It is used only when Models.dev has no usable price for
  a model; a Models.dev price and a deployment override always win. A model
  the table does not list is unaffected.
- **`priceSource: "local-fallback"`.** A cost row priced from the table carries
  this source and a `priceVersion` of `sha256:` plus the digest of the table
  file. A row priced from Models.dev still says `models.dev`.
- **Unpriced stays loud.** A model with no price in Models.dev, the table, or
  the bundled snapshot is still reported unpriced, with a null cost; it is never
  shown as zero. The table lists models checked and found to have no published
  price, with the reason, and gives them no rate.

### Changed

- Lookup order is now: deployment override, Models.dev, local table, bundled
  snapshot. For the models the table lists, a row that was labelled `bundled`
  is now labelled `local-fallback`, and cache-tier rates come from the table
  where the provider publishes them instead of the input-rate proxy.

### Known limits

- The table holds one rate per model. A provider tier that bills long prompts at
  a higher rate is not modelled; the table's `basis` field says where this applies.

## 2.4.0-rc.2 — 2026-11-17

Fixes the decision/run correlation so each model call has exactly one routing
record and its cost row names that record. No routing choice changes: the same
inputs select the same models as in 2.4.0-rc.1.

### Fixed

- **One routing record per model call.** The decision made before the reply
  (the preflight) is now held and written only when the model hook uses it. When
  the model hook cannot reuse it (the provider is unavailable, or the held
  decision is replaced), only the fresh decision is current and the held one is
  written once, marked `superseded: true` with `supersededBy` naming the decision
  that replaced it. Previously both were written for one call and the first had no
  cost row, so a count of decisions against cost rows looked like missing cost
  rows although every call was priced.
- **The held decision is found more reliably.** It is matched by run id when both
  hooks carry one, then by the prompt fingerprint, then, within a few seconds, by
  session when the host presents the prompt in a different form to each hook. A
  held decision whose model call never arrives is written once when it expires,
  marked `unconsumed: true`.
- **Repeat prompts are no longer cost rows without an id.** A repeat prompt
  suppressed as a duplicate now keys its cost row to the decision that suppressed
  it (`requestIdReason: "duplicate-prompt-suppressed"`) instead of writing
  `requestId: null`.
- **Cost rows carry replaced ids.** When a run's decision is replaced, its cost
  row lists the earlier ids in `supersededRequestIds`.

### Reporting note

Check cost visibility per model call (each cost row has a `requestId` or an
explicit reason) and leave `superseded` and `unconsumed` routing records out of a
routed-without-cost count.

## 2.4.0-rc.1 — 2026-10-30

Labeled-turn routing, built to `docs/design/LABELED-TURN-ROUTING.md`.
On a labeled turn ToggleLogic now
owns the model choice with a clear precedence and can resolve a task label through
a capability floor, and local turns are priced as an explicit, visible zero. All
new configuration is additive with empty defaults.

### Behavior changes — read these

- **Local turns are now priced at an explicit, visible $0** (basis
  `local-zero-cost`), not left visible-but-unpriced. A configured local provider
  produces a real `$0` ledger row distinct from both a hosted priced estimate and
  the loud hosted-unpriced path (which stays loud for hosted models that cannot be
  priced). The offline exporter and ledger reader carry the new basis and count
  such rows as priced zero, not unpriced.
- **A new precedence-4 integration route-hint tier** applies on a *labeled* turn
  only, and only below owner `/model`, owner pins, and configured routes / work
  classes. An externally-supplied binding carried as spawn-time session metadata
  (`event.metadata.routeHint`, read by generic field name) is used only when the
  engine's own rules decline. A present-but-unusable hint fails **loud**
  (`integration_route_hint_unusable`); a hint to an unavailable provider fails
  over; neither drops silently to the box default. Deployments that configure no
  hint see no change.

### Added

- **Work-class capability floor.** A `workClasses.<label>` entry resolves a
  task label through an ordered family `route` gated by `requires` (opaque
  capability tokens) **and** an optional `latencyBudgetMs`. A route member is
  eligible only when it is resolvable, reachable, capable, and within the latency
  budget — so a capable-but-too-slow local family is excluded in favor of the next
  route member. Local-first falls out of route order. When no member meets the
  floor the decision is a loud `work_class_floor_unmet` passthrough — capability-
  gated work (e.g. forced structured output) is never routed to a non-capable
  family. The floor is answered by the licensed Intelligence seam when present
  (synchronous, pre-warmed — never blocking the hot path) and otherwise by the
  deployment-declared `capabilities` and `familyLatencyMs` data maps; when neither
  can answer, it fails loud (no silent bypass).
- **Integration route hint.** Generic `routeHint`
  (`{ providerOverride?, modelOverride? }`) plumbed through the Decision API
  (`work.routeHint`) and the OpenClaw adapter into the precedence-4 tier above.
- **Seam ABI extension** for the capability query, implemented by a licensed layer
  ≥ the paired release; additive and declined gracefully when absent.
- New config blocks `workClasses`, `capabilities`, `familyLatencyMs` — all additive
  with empty defaults; a loud warning on `workClasses` key collisions.

### Compatibility

Minor. Empty `workClasses` / `capabilities` / `familyLatencyMs` and an absent
`routeHint` ⇒ byte-identical behavior to 2.3.0 (verified by replay of a recorded
routing log: zero differences). Owner `/model`, owner pins and configured routes
are unchanged. The new selection reasons are treated as not-replayable, so recorded
logs from earlier releases replay unchanged.

## 2.3.0 — 2026-10-25

Milestone M6 — per-task owner pins, built to
`docs/design/M6-PER-TASK-OWNER-PINS.md`. The owner can pin a model — an exact ref
or a model family — to a single labelled task, or to all tasks, and every
decision now reports what is pinned, to what, and why.

- **Per-task and all-tasks owner pins.** One state file holds every scope: an
  `all` pin (the former global owner override) plus any number of `task:<label>`
  pins. The most specific applicable pin wins — a task pin beats the all-tasks
  pin. A pin target may be an exact model ref or a model family. An all-tasks
  pin now **requires an expiry** at set time; an existing one with no expiry
  keeps working and is reported as held.
- **`togglelogic-pin` CLI** (new in `bin/`): `set` / `clear` / `list` pins, with
  an exclusive lock, atomic write, and schema validation. The routing hook only
  ever reads; the CLI is the only writer.
- **A `pins` block on every decision.** The Decision API response, the routing
  record, and the audit `routing.decision` details carry a per-turn pins
  snapshot — including a pin that exists but was **not** applied, with the reason
  (expired / unavailable / outranked / inactive / malformed).
- **Family pins and `family:` configured routes** resolve through the existing
  lineage resolver. A family that cannot resolve fails **loudly**, never a silent
  model.
- **Pinned provider down → loud failover.** A pinned model whose provider is
  unavailable runs the same failover path a configured route uses; the pin is
  reported `not_applied / unavailable` with the failover target, and the pin's
  ref is never served to a dead provider. With no available target the decision
  is `fallback_unresolved` (loud).
- **Audit events.** `owner_pin_change` (one-shot per observed file version) and
  `owner_pin_rejected` (a malformed, fail-closed scope) account for every
  set/clear and every rejection in the audit stream, via the single audit writer.
- **`taskPins` capability gate** with a live health reason that flips from
  `no-task-labels-seen` to `active` on the first observed labelled turn, so an
  operator can see whether per-task routing is reaching the engine.
- **Fixed:** `togglelogic-pin list` (and `set`/`clear`) now read a legacy v1
  owner-override file through the engine's shared v1→v2 path, so the CLI and
  the routing engine agree.

**Behavior changes — read these.**

- **An explicit `/model` pick now beats an active all-tasks owner override.** In
  2.2.x the override won; in 2.3.0 the owner's own in-chat pick (a selection the
  host marks `source: "user"`) wins over every pin. The override still beats a
  skill's request selection and the configured route — that is unchanged, and a
  skill can never override an owner pin. **Host-contract note:** on a host where
  several people may chat, every allowed chat user's `/model` pick counts as the
  owner's; a host that needs otherwise must not mark such picks `source: "user"`.
- **Configured route keys and task labels now match case-insensitively.** Both
  are normalized by lowercasing and trimming, so a route key `Inventory-Sync` and
  a turn labelled `inventory-sync` match. Two keys that normalize to the same
  scope collide: the engine keeps the last and emits a **loud** config warning.
  Deployments that already emit lowercase labels are unaffected; mixed-case
  `configuredRoutes` keys may see matching change.
- **Family pins resolve in the owner's configured order** at decision time (the
  first configured-and-allowed member), not by release date. Release-date
  ordering applies only on the async failover path.

## 2.3.0-rc.1 — 2026-10-24

Milestone M6 — per-task owner pins, built to
`docs/design/M6-PER-TASK-OWNER-PINS.md`. The owner can pin a model — an exact ref
or a model family — to a single labelled task, or to all tasks, and every
decision now reports what is pinned, to what, and why.

- **Per-task and all-tasks owner pins.** One state file holds every scope: an
  `all` pin (the former global owner override) plus any number of `task:<label>`
  pins. The most specific applicable pin wins — a task pin beats the all-tasks
  pin. A pin target may be an exact model ref or a model family. An all-tasks
  pin now **requires an expiry** at set time; an existing one with no expiry
  keeps working and is reported as held.
- **`togglelogic-pin` CLI** (new in `bin/`): `set` / `clear` / `list` pins, with
  an exclusive lock, atomic write, and schema validation. The routing hook only
  ever reads; the CLI is the only writer.
- **A `pins` block on every decision.** The Decision API response, the routing
  record, and the audit `routing.decision` details carry a per-turn pins
  snapshot — including a pin that exists but was **not** applied, with the reason
  (expired / unavailable / outranked / inactive / malformed).
- **Family pins and `family:` configured routes** resolve through the existing
  lineage resolver. A family that cannot resolve fails **loudly**, never a silent
  model.
- **Pinned provider down → loud failover.** A pinned model whose provider is
  unavailable runs the same failover path a configured route uses; the pin is
  reported `not_applied / unavailable` with the failover target, and the pin's
  ref is never served to a dead provider. With no available target the decision
  is `fallback_unresolved` (loud).
- **Audit events.** `owner_pin_change` (one-shot per observed file version) and
  `owner_pin_rejected` (a malformed, fail-closed scope) account for every
  set/clear and every rejection in the audit stream, via the single audit writer.
- **`taskPins` capability gate** with a live health reason that flips from
  `no-task-labels-seen` to `active` on the first observed labelled turn, so an
  operator can see whether per-task routing is reaching the engine.

**Behavior changes — read these.**

- **An explicit `/model` pick now beats an active all-tasks owner override.** In
  2.2.x the override won; in 2.3.0 the owner's own in-chat pick (a selection the
  host marks `source: "user"`) wins over every pin. The override still beats a
  skill's request selection and the configured route — that is unchanged, and a
  skill can never override an owner pin. **Host-contract note:** on a host where
  several people may chat, every allowed chat user's `/model` pick counts as the
  owner's; a host that needs otherwise must not mark such picks `source: "user"`.
- **Configured route keys and task labels now match case-insensitively.** Both
  are normalized by lowercasing and trimming, so a route key `Inventory-Sync` and
  a turn labelled `inventory-sync` match. Two keys that normalize to the same
  scope collide: the engine keeps the last and emits a **loud** config warning.
  Deployments that already emit lowercase labels are unaffected; mixed-case
  `configuredRoutes` keys may see matching change.
- **Family pins resolve in the owner's configured order** at decision time (the
  first configured-and-allowed member), not by release date. Release-date
  ordering applies only on the async failover path.

## 2.2.1 — 2026-10-22

Documentation only. The README now links the changelog (togglelogic.ai/changelog
and GitHub releases), and ClawHub releases now carry release notes. No code or
behavior change from 2.2.0.

## 2.2.0 — 2026-10-22

Milestone M1 part 1 — host adapters and the gateway-neutral Decision API, built
in the steps of `docs/design/M1-HOST-ADAPTERS-AND-DECISION-API.md` §7 (steps 1–5
and 8). OpenClaw routing is unchanged at every step. Behavior changes, all
below: the audit outcome for unchanged-model decisions, the notification
interpreter default, and the new-session marker folder fix.

- **Step 2 — injected paths, clock and state store (no behavior change).**
  New host-neutral `src/core/paths.js` (`createPaths({ home, stateDir })`),
  `src/core/clock.js` and `src/core/state-store.js` (atomic JSON documents;
  a missing document reads as null, a corrupt one throws). The OpenClaw
  adapter (`src/adapters/openclaw/paths.js`) resolves HOME and
  `OPENCLAW_STATE_DIR` exactly as 2.1.x and injects one `paths` object into
  the audit log, routing log, usage events, cost log, pricing cache, balances,
  owner override, governed escalation and the Intelligence detector. A test
  fails if anything under `src/core/` reads the environment, the OS home or
  the host SDK.
- **Step 3 — `decide()` extracted into `src/core/decide.js` (no behavior
  change).** `createDecisionCore({ policy, services })` runs the decision order
  of design §4.3 on a `DecisionRequest` (`requested`, `defaultRef`,
  `candidates`, `fallbacks`) and returns a `togglelogic.decision/v1` response
  (`decision`, `reason`, `rationale`, `engine`). The OpenClaw interceptor is
  now `toDecisionRequest` → `decide` → `applyDecision`; preflight caching,
  duplicate-prompt suppression and session-store provenance stay in the
  adapter, and host state is still read at the same point in the order.
  Proof: a recorded-decision replay fixture (38 scenarios, every selection
  reason, recorded from the step-2 code) must match exactly: return value,
  routing record, audit events, usage events, warnings and seam calls.
- **Step 4 — OpenClaw adapter (no routing behavior change).** Everything
  OpenClaw-specific now lives in `src/adapters/openclaw/`: the plugin entry
  (`entry.js`, `definePluginEntry`), hook registration and service wiring
  (`register.js`), the routing hook (`interceptor.js`), session-store
  provenance (`session-store.js`), the conversation-access check and the
  owner-override notification helper. `src/index.js` only carries the version
  label and builds the adapter. The old module paths re-export the new ones, so
  imports keep working. A test fails if OpenClaw-only code appears outside the
  adapter.
- **Fixed: new-session marker folder.** It now follows the same state-path
  rules as every other ToggleLogic file (HOME, and `OPENCLAW_STATE_DIR` with
  `~` expansion). Before, a `~/…` state dir produced a literal `~` folder.
  With `OPENCLAW_STATE_DIR` unset the folder is unchanged.
- **Step 5 — Decision API v1 responses, decision matrix and replay.**
  `decide()` now returns a response that validates against
  `docs/design/schemas/decision-response.v1.schema.json`: it adds
  `policyDigest` (`sha256:` of the canonical policy JSON) and `costEstimate`
  (dollars for the model that will run, only when the caller supplies
  `usageEstimate` and a pricing service; otherwise `priced: false`, `usd: null`
  and a named `unpricedReason` — never a $0 stand-in), and omits empty
  `provider`/`model` instead of sending null. The internal `recorded` flag is
  gone from the response. New `src/core/request.js` maps a v1 wire request to
  the core request; `content` is never copied. New
  `togglelogic-decide replay --log <routing.jsonl> --config <file> [--json]`
  re-runs recorded routing decisions against a policy and prints the
  differences (exit 2 when any differ). Records that depended on state the log
  does not carry (owner override, the Intelligence seam, provider availability,
  dispatch errors, or a host task label the log did not carry when the policy
  routes on labels) are counted by reason, not guessed at. Replay reads only
  and writes nothing. Invalid token counts and pricing-service errors give
  `invalid_usage_estimate` and `pricing_error`; `decide()` never throws on a
  cost estimate. Tests: a 112-row decision matrix (modes × requested source ×
  provider availability) validates every request and response against the v1
  schemas, requires the OpenClaw hook to return exactly the core's decision,
  and proves request content never reaches a response, routing record, audit
  event or warning.
- **Changed: audit outcome for unchanged-model decisions.** A
  `routing.decision` audit event for a decision that leaves the model unchanged
  is now `noop`; 2.1.x reported `success` when the passthrough came from mode
  dispatch (passthrough mode, no configured or cheap route, Intelligence
  declined, shadow or unavailable). Routing is unchanged. The replay fixture
  was re-recorded and differs from the step-2 recording only in that field, in
  those 7 scenarios.
- **Step 8 — Changed: owner-override notification interpreter is
  configurable.** New `ownerOverride.askInterpreter` (default `python3`,
  resolved from the gateway's `PATH`; a value containing `/` or starting with
  `~` is a file path). 2.1.x always ran `/usr/bin/python3`; to keep exactly
  that, set `askInterpreter` to `/usr/bin/python3`. Only matters when
  `features.ownerOverrideAsk` is enabled. The plugin manifest accepts the new
  key.
- **Step 8 — Deprecated: `src/enforcement/bounded-executor.js`.** It was never
  wired into the plugin. It is now excluded from the npm package and stays in
  the repository only for its tests; the next major removes it.
- **Fixed (tests only): the packaging check no longer spawns npm.** The test
  that proves the deprecated bounded executor stays out of the package now
  asserts the `files` ordering directly instead of running `npm pack` in a child
  process, which raced with other test files under parallel runs. The packed
  file list itself is still verified by `npm pack --dry-run` in every release
  task. No product-code or behavior change.

## 2.1.6 — 2026-10-17

Patch over 2.1.5. Owner opt-in invoice eligibility for public-rate estimates.
Default behavior is unchanged.

- **Added: `costVisibility.attribution.invoiceEstimates`** (boolean, default
  `false`). When a deployment owner sets it to `true`, a cost row that is priced,
  has complete usage and belongs to a billable deployment is written with
  `invoiceEligible: true`. Its `invoiceEligibleReason` stays
  `public-rate-estimate`, so the basis is always visible. Unpriced,
  usage-missing and non-billable rows are never eligible; they stay loud, never
  $0. Provider-invoice reconciliation can replace the estimate later.
- **Fixed:** the export kept a recorded `invoiceEligible: true` even on a
  non-billable row; it now keeps eligibility only while the row is billable.
- Every cost row and export row continues to carry `requestId` (or
  `requestIdReason` when correlation is unavailable).
- No change to export columns, file layout or routing.
- `.claude/settings.local.json` added to `.gitignore`.

## 2.1.5 — 2026-10-13

Patch over 2.1.4. Audit-write failures are loud, counted and recovered; CI runs
on the supported Node versions and against a real OpenClaw host package. No
configuration or file-layout change.

- **Fixed: audit-write failures were silent after the first.** The audit writer
  warned once and then dropped every later failure for the life of the process.
  Now every failed write is counted, and:
  - an error-level host log names the error code, the count and the time of the
    first failure — on the first failure, then at most once a minute with
    cumulative and since-last-report counts, and again at every `session_start`
    while writes keep failing;
  - an `audit_write_failed` event (counts, timestamps, error code; no paths or
    error text) is written to the separate events file;
  - the audit capability gate (`id: "audit"`) reports `ready: false,
    reason: "audit-write-failing"`; the gate is included in the
    `plugin.register` audit record and exposed by `audit.health()`;
  - the first successful write afterwards is followed by an
    `audit.write.recovered` record (controls AU-2, AU-3, AU-5, AU-12) stating
    `failedCount`, `firstFailureAt`, `lastFailureAt`, `lastErrorCode` and
    `recordsLost`, so every gap is visible in the audit log itself.
  Routing and dispatch remain fail-soft; failed records are not buffered.
- **Added: license-header and patent-identifier test.** Nine source files that
  lacked the published license header now carry it
  (`index.js`, `capabilities.js`, `routing/interceptor.js`, `config/normalize.js`,
  `path-utils.js`, `registration-mode.js`, `governance/approval-gate.js`,
  `enforcement/artifact-manifest.js`, `enforcement/bounded-executor.js`);
  `tests/license-header.test.js` fails on any shipped file without it.
- **CI:** Node 24 and 26 on Linux, macOS and Windows (Windows informational
  until its first green run), plus a host-compatibility job that installs
  OpenClaw 2026.9.9 and 2026.10.2 and registers the plugin against the real
  plugin SDK (`tests/openclaw-host-compat.test.js`; skipped locally when no
  OpenClaw package is installed). CI previously declared Node 22, which the
  supported OpenClaw host does not run on.
- Tests: 8 new; 198 pass without a host package, 200 with one (Node 24.21 and
  26.11 on Linux, OpenClaw 2026.9.9 and 2026.10.2).

## 2.1.4 — 2026-10-12

Patch over 2.1.3. Session model pins are recognised by provenance again on
OpenClaw releases that keep sessions in SQLite.

- **Fixed: a user's session pin is honored even when it names the agent's
  default model.** The pin reader now asks the host through its read-only
  session accessor (`api.runtime.agent.session.getSessionEntry`), which every
  plugin receives and which returns `modelOverrideSource`. A `user` pin wins
  above routing (`selectionReason: user_selection`, `pin_source: host_runtime`).
  Previously such a pin was routed away from, because `request_selection` only
  sees a *difference* from the default. This removes the 2.1.3 "known
  limitation"; no host change is needed.
- **Fixed: a host-set `auto` override is no longer treated as a user choice.**
  When the session's stored override has `modelOverrideSource: "auto"` (or host
  fallback provenance) and is the model the host resolved, routing applies
  normally. An explicit one-off `--model` that differs from it is still honored
  via `request_selection`. `modelOverrideSource: "default"` is not protected.
- **Changed:** the legacy `sessions.json` reader is now the fallback, used only
  when the host has no session accessor (older OpenClaw). The once-per-run
  `session_pin_store_absent` audit event and warning now fire only when neither
  source can be read, and include the host error when there is one.
- Removed `canary-2.1.2.mjs` and `docs/PROPOSAL-fail-closed-mode.md` from the
  repository root (internal working files; never in the package).
- Tests: 9 new (`tests/session-pin-host-runtime.test.js`); 192 pass.

## 2.1.3 — 2026-10-12

Patch over 2.1.2. Session model-pin observability + clarity. On OpenClaw
releases that keep sessions in SQLite, the legacy per-agent pin store
`sessions/sessions.json` does not exist, so `src/routing/session-store.js`
always returns `read_error` and the interceptor's `user_selection` branch
(which requires `status: "found"`) never fires. This was silent.

- **A user's model selection is still honored** on these releases: when the host
  resolves a one-off `--model` or a stored `/model` session pin into the
  request's model, the interceptor's `request_selection` branch (added in 2.0.3)
  passes it through above routing. That path reads the host-resolved model from
  the hook context, not the legacy file, so it is unaffected by the SQLite move.
- **New:** the plugin now emits a `session_pin_store_absent` audit event (and an
  info log) **once per gateway run** when the legacy pin store is unreadable, so
  the inert legacy path is observable instead of silently dead. It records the
  store path + read error only — never conversation content.
- The legacy `sessions.json` reader is **retained** (it still works on older
  OpenClaw releases that have the file); nothing is removed, so there is no
  regression for those deployments.
- Tests cover the once-per-run emit on `read_error` and that `request_selection`
  still honors a host-resolved non-default model with no `sessions.json` present.

Known limitation (needs an OpenClaw host change, not a Free-plugin fix): a user
pin **equal to** the agent's host default is not "locked" — `request_selection`
only triggers on a *difference* from the default, and OpenClaw does not expose
the pin's provenance (user vs auto) to a plugin hook, so the plugin cannot tell
a deliberately-pinned default from an ordinary default. Tracked for a host RFE.

## 2.1.2 — 2026-10-11

Patch over 2.1.1. Makes the conversation-access hook-permission defect
observable. When `features.routing.enabled` is true but the host has not set
`plugins.entries.togglelogic.hooks.allowConversationAccess: true`, the host
blocks ToggleLogic's conversation hooks, so routing silently never fired and
turns fell through to the host default model — the only prior signal was a
host-side startup warning. The plugin now surfaces it itself:

- Error-level startup log naming `plugins.entries.togglelogic.hooks.allowConversationAccess`
  and stating routing is disabled until the flag is set to true and the gateway
  is restarted.
- A `routing.skipped` audit event (controls AU-2 / AU-3 / AU-12), emitted once
  at register time and again on each `session_start` — a non-gated lifecycle
  hook that still fires — so the skip recurs every time routing is skipped. No
  conversation content is recorded.
- When access is denied the routing conversation hooks are no longer registered
  (they would be blocked anyway); the routing and governedEscalation capability
  gates report `ready: false` with reason `conversation-access-denied` in the
  `plugin.register` audit — the readiness indicator.
- A reusable health-check primitive (`togglelogic-conversation-access-required`,
  `src/health/conversation-access-check.js`) encodes the not-ready logic and is
  unit-tested. NOTE: OpenClaw 2026.9.9 does **not** run an external plugin's
  health checks in `openclaw doctor` (doctor loads external plugins with
  `activate:false`), so this primitive is not surfaced there today; the live
  readiness signal is the capability gate + error log + `routing.skipped` audit
  above. The primitive ships ready for a host/bundling that runs plugin health.
- README documents the flag.

Routing code behavior when conversation access **is** granted is unchanged.

## 2.1.1 — 2026-10-10

Documentation only. No code or behavior change from 2.1.0; hosts on 2.1.0 do not
need to upgrade.

- README now describes spend tracking and links to togglelogic.ai, including
  [what it costs us](https://togglelogic.ai/spend-tracking/).

## 2.1.0 — 2026-10-10

Spend tracking release. Same code as 2.1.0-rc.3; only the version changes.

- Every routed call is recorded in dollars with lineage, price source, billable
  flag and invoice-eligibility reason, correlated to the routing requestId.
- Call-time cost events, monthly CSV/JSON export (`togglelogic-cost export`),
  monthly budget alerts and prepaid top-up balance estimates.
- Billing refusals are detected from provider error evidence; the provider is
  put in cooldown and later turns reroute, while owner overrides still win.
- Ordered fallback by model lineage (`routing.fallbackLineages`). Off unless
  configured.

### Install notes

- If your host pins the ToggleLogic Free version in a plugin or skill inventory
  snapshot, regenerate that snapshot for 2.1.0 **before** the gateway restart.
  Otherwise the host may refuse the version mismatch and need a second restart.
- Keep rollback copies of the plugin **outside** the plugin extensions folder.
  The host scans every folder there, and a backup copy causes a
  "duplicate plugin id: togglelogic" warning.

## 2.1.0-rc.3 — 2026-10-05 (release candidate: integration fixes; canary host)

- Keep registration active when fallback lineages are invalid, auditing rejected entries while retaining valid order; share one usage-events writer across routing, provider availability, and cost observation.

## 2.1.0-rc.2 — 2026-10-05 (release candidate: TL-5, TL-6, fallback lineages; canary only)

- Resolve fallback lineages to the newest host-configured child using public release dates, skip provider cooldowns, audit unresolved plans, and share mid-name version derivation with the cost ledger.

- TL-6: Record prepaid top-ups, report honest remaining-balance estimates with missing-cost counts, and persist once-per-top-up low-balance alerts.

- TL-5: Detect billing refusals from provider error evidence, emit provider availability events, and reroute subsequent turns during cooldown while preserving owner overrides.

## 2.1.0-rc.1 — 2026-10-03 (release candidate: TL-2, TL-9, TL-7; canary only)

- TL-7: Complete attributed call rows with lineage and price provenance, explicit
  billable/invoice eligibility, offline monthly CSV/JSON exports and dollar
  rollups, and restart-aware monthly budget threshold events with missing-cost counts.

- TL-9: Emit deduplicated call-time cost events and matching audit records; distinguish priced, unpriced, and usage-missing summaries without coverage upsells. Daily summaries now use UTC day boundaries
  instead of host-local time; rename the unpriced reason `not-in-curated-free-set`
  to `outside-price-coverage`; take the ledger `provider` field from the host event.

- TL-2: correlate cost-ledger calls with the routing requestId (also used as
  audit correlationId) through host run/turn identity. Missing correlations
  and aggregate summaries explicitly record requestId: null and requestIdReason.

## 2.0.4 — 2026-09-26

- Correct the runtime version label: 2.0.3 reported itself as 2.0.2 in routing
  and audit records. No behavior change from 2.0.3.
- Add a release guard test so the runtime version must match package.json.

## 2.0.3 — 2026-09-26

- Honor an explicit model choice. When the host resolves a request to a model
  other than the agent's configured default — a one-off `--model`, a `/model`
  selection held in the host's session state, or a host fallback attempt —
  ToggleLogic Free now passes it through (`selectionReason: "request_selection"`)
  instead of silently replacing it with its routing default.
- Fixes user `/model` selections being overridden on OpenClaw releases that store
  sessions in SQLite, where the legacy `sessions/sessions.json` no longer exists.
- Owner overrides still take precedence. Requests on the host default route as before.

## 2.0.2 — 2026-09-20

- Eliminate an OpenClaw lifecycle race that could let a brand-new session reach
  model resolution before its `session_start` signal was visible to routing.
- Apply a bounded settling window only on the first routing observation of a
  session; established sessions continue without the delay.
- Discard late lifecycle markers after a session has already been observed so a
  later turn cannot be mistaken for the first turn.

## 2.0.0 — 2026-09-18

This release restores the canonical ToggleLogic Free product boundary.

### Included in ToggleLogic Free

- Generic model routing from owner overrides, host-supplied structured labels,
  deployment-declared defaults, or the separately licensed Intelligence seam.
- Generic approval, audit, cost-visibility, and bounded-execution primitives.
- Fail-loud compatibility verification between Free and Intelligence releases.

### Removed from ToggleLogic Free

- Assistant-specific intent interpretation and workflow resolution.
- Application-owned contracts, identities, integration policy, and presentation.
- Public workflow planning/run tools and their application-specific configuration.
- In-package model-family catalog judgment; that judgment belongs to Intelligence.

These removals are intentionally breaking, which is why the release is 2.0.0.
Deployments that used the removed 1.7.x surface must install an application-side
orchestration adapter before upgrading.

### Correction to the 1.7.x narrative

The 1.7.x changelog described application workflow improvements as ToggleLogic
Free capabilities. That description blurred the product boundary. Those changes
belonged to the consuming assistant layer. They are not capabilities of the Free
product and are not included in the 2.0.0 package.
# 2.0.1 (2026-09-19)

- Keep governed model approvals bound to their original request for a practical 30-minute default window.
- Fail closed when a late approval arrives after expiry, instead of allowing the bare approval to become a new model request.
- Default cost receipts to governed escalations only; ordinary conversation remains conversational. Deployments may restore the former behavior with `governedEscalation.receiptMode: "always"`.
