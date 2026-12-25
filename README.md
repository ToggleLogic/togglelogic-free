# ToggleLogic Free

Model routing and cost control for OpenClaw — https://togglelogic.ai/. ToggleLogic Free picks the model for each task in OpenClaw and records every model
call in dollars. Calls it cannot price are reported as unpriced, never hidden, and
the owner can pin the model a conversation or task uses.

It is a generic model-routing and enforcement connector for OpenClaw.

It provides:

- sticky owner model overrides;
- static routing from host-supplied structured labels;
- a deployment-declared cheap default;
- a compatibility seam for separately licensed ToggleLogic Intelligence;
- one-time approval controls for configured external-model escalation;
- structured routing and cost audit records;
- spend tracking: every model call recorded in dollars, with monthly CSV/JSON
  export, budget alerts, prepaid balance estimates, and rerouting around
  providers that refuse calls for billing reasons; and
- neutral bounded-execution envelope validation for trusted consumers.

It deliberately does not provide an assistant, memory, installed-skill discovery,
intent-to-workflow resolution, business contracts, integration-specific policy, or
owner-facing workflow presentation. Those belong to the consuming application.

## Why upgrade to ToggleLogic Intelligence

ToggleLogic Free follows the rules you write. ToggleLogic Intelligence is the separately licensed decision layer that chooses the AI for each job.

- Picks the model for each task from capability, cost, provider availability and your policy, with no routing table to maintain by hand.
- Maintained model registry: a curated, current record of models, their families, suitability and cost, so routing keeps up as new models ship.
- Policy controls: allowed model families, owner overrides and spending limits. Every choice is logged with the rule that allowed it.
- Verified releases: each release carries a manifest that Free checks before it loads.
- Safe evaluation: Intelligence first records what it would choose; you decide what it may control.
- Engineering support from the team that builds ToggleLogic.

Intelligence installs beside Free and runs on your own systems. It is privately distributed and not on ClawHub. Request an evaluation: https://togglelogic.ai/intelligence/

## Configuration

Routing is opt-in:

```json
{
  "plugins": {
    "entries": {
      "togglelogic": {
        "enabled": true,
        "hooks": { "allowConversationAccess": true },
        "config": {
          "mode": "auto",
          "features": {
            "routing": { "enabled": true },
            "costVisibility": { "enabled": true }
          }
        }
      }
    }
  }
}
```

`configuredRoutes` matches only structured labels supplied by the host. ToggleLogic
Free never reads prompt text to infer a workflow.

### Provider refusals

When a provider refuses the account — a billing refusal (HTTP 402, or an
answer saying the account's credits or billing are used up, even when it comes
with a rate-limit status) or an authentication refusal (HTTP 401, or 403 about
the key) — ToggleLogic Free makes that provider ineligible at once, for
`routing.refusalCooldownMinutes` (default 360). The state survives a restart.
Every decision skips it and names the skipped models in the routing record
(`skipped_refused_provider`), and the host's fallback chain is returned without
it. If every candidate has refused, the decision fails loudly instead of picking
some other model. A successful call to the provider clears it early; so does

```sh
togglelogic-cost providers                    # list refused providers and until-times
togglelogic-cost providers --clear <provider> # make one eligible again now
```

A plain rate limit is not a refusal and stays retryable.

## Owner pins

The owner can pin a model to a single labelled task, or to every task. Pins are
set from the command line with `togglelogic-pin`; the routing hook only reads
them, and each pin is one line in `list`.

```sh
# pin an exact model for one task
togglelogic-pin set --scope task:inventory-sync --model anthropic/claude-opus-4-8 --config openclaw.json
# pin a model family for one task (resolves to a configured member)
togglelogic-pin set --scope task:drafts --family google/gemini-3.5-* --config openclaw.json
# pin all tasks (an all-tasks pin must carry an expiry)
togglelogic-pin set --scope all --model anthropic/claude-sonnet-4-6 --expires +72h --config openclaw.json
# clear one pin, or list every pin
togglelogic-pin clear --scope task:inventory-sync --config openclaw.json
togglelogic-pin list --config openclaw.json
```

**Decision order (highest first):** the owner's own in-chat `/model` pick → owner
pins (a task pin, else the all-tasks pin) → a skill's requested model → the
configured route. A skill can never override an owner pin. A pin applies to a
run's first model attempt; if that attempt fails and the host tries its own
fallback models, the pin yields and those fallback models run as configured
(the routing record says `owner_pin_yielded_fallback` and names the pinned
model that failed). On a host where
several people may chat, every allowed chat user's `/model` pick counts as the
owner's; a host that needs otherwise must not mark such picks `source: "user"`.

**How long a pin lasts (2.5.0).** A pin can last for one task or until it is
removed:

- `--lifetime task`: the pin covers the next owner run (for a task pin, the next
  run carrying its label), including that run's fallback attempts and the
  sub-agent runs it starts. When that run's final reply is delivered, or it ends
  with no reply, an error or an abort, the pin is released and the next turn is
  routed as if no pin existed. A task pin that no run takes within
  `ownerOverride.taskPinStartWindowMinutes` (default 30) lapses. Scheduled runs
  never take or use a pin.
- `--lifetime sticky`: the pin holds until it is cleared or its expiry passes
  (the behaviour before 2.5.0).
- A pin without a lifetime uses `ownerOverride.defaultPinLifetime`, which is
  `"sticky"` unless the deployment sets `"task"`. An expiry still applies to a
  task pin when it is earlier.

```sh
togglelogic-pin set --scope task:inventory-sync --model anthropic/claude-opus-4-8 --lifetime task --config openclaw.json
```

ToggleLogic never edits the pin file. It records each release in its own state
file (`ownerOverride.lifetimeStatePath`), writes one `owner_pin_released` audit
event (`reason`: `task_complete`, `task_failed` or `lapsed`), and, when the
owner-override ask is enabled, runs the ask consumer once with
`{"reason": "pin_released", "release_reason", "scope", "model_ref", "set_at_ms"}`
so the deployment can tell the owner and clear the pin. The next routing record
carries `pinReleasedPrior`. If ToggleLogic cannot tell whether the task finished
(its state is unreadable, or the gateway restarted during the task), it releases
the pin at the next owner run rather than keep it. Details:
[docs/design/OWNER-PIN-TASK-LIFETIME.md](docs/design/OWNER-PIN-TASK-LIFETIME.md).

ToggleLogic Free never recommends a model — choosing the model is the owner's
job. Want the best model recommended for each task? See ToggleLogic Intelligence
— https://togglelogic.ai.

## Conversation access is required for routing

Routing runs on OpenClaw's conversation hooks. Because ToggleLogic Free is a
non-bundled plugin, the host will **not** let it register those hooks unless you
explicitly grant permission:

```json
"hooks": { "allowConversationAccess": true }
```

(under `plugins.entries.togglelogic`, as shown in the snippet above). Without
`plugins.entries.togglelogic.hooks.allowConversationAccess: true`, routing is
**disabled**: the routing hook never fires and every turn falls through to the
host default model unrouted. ToggleLogic Free detects this at startup and makes
it observable — an error-level startup log naming the setting, a `routing.skipped`
audit record, and a not-ready routing capability gate in the plugin-registration
audit — so the misconfiguration is never silent. Set the flag to `true` and
restart the gateway to enable routing.

### Audit-write failures are loud

If the audit log cannot be written (full disk, missing or read-only directory),
ToggleLogic Free keeps routing but never fails silently: every failed write is
counted; an error-level log is written on the first failure and at most once a
minute after that, and at every session start while the problem lasts; an
`audit_write_failed` event (counts and error code only) goes to the separate
events file; and the audit capability gate reports not ready. When writes
succeed again, an `audit.write.recovered` record in the audit log states how
many records were lost and when.

## Spend tracking

ToggleLogic Free records each routed model call with the machine it ran on, the
provider, the model family and exact model, its estimated cost in dollars at the
provider's published rate, where that price came from, and whether the call is
billable. A call without a price is counted and flagged, never shown as $0.00.

We run our own agent fleet on it. See our real numbers, model by model:
[Know what your AI costs](https://togglelogic.ai/spend-tracking/).

Details: [cost ledger and exports](docs/COST-LEDGER.md),
[cost events](docs/COST-EVENTS.md), [prepaid balances](docs/PREPAID-BALANCES.md),
and [fallback by model family](docs/FALLBACK-LINEAGES.md).

## Product boundary

The controlling boundary is [docs/INTEGRATION-RESPONSIBILITY-CONTRACT.md](docs/INTEGRATION-RESPONSIBILITY-CONTRACT.md).
Version 2.0 removes the application-specific orchestration surface that was
mistakenly included in the 1.6–1.7 line.

## Changelog

- Release notes for every version: [togglelogic.ai/changelog](https://togglelogic.ai/changelog/)
- GitHub releases: [github.com/ToggleLogic/togglelogic-free/releases](https://github.com/ToggleLogic/togglelogic-free/releases)
- Full history: [`CHANGELOG.md`](CHANGELOG.md) in this package.

## Links

- Website: [togglelogic.ai](https://togglelogic.ai/)
- What it costs us: [togglelogic.ai/spend-tracking](https://togglelogic.ai/spend-tracking/)
- Release notes: [togglelogic.ai/changelog](https://togglelogic.ai/changelog/)
- GitHub releases: [github.com/ToggleLogic/togglelogic-free/releases](https://github.com/ToggleLogic/togglelogic-free/releases)

## License

See [LICENSE](LICENSE), [NOTICE.md](NOTICE.md), and [TRADEMARKS.md](TRADEMARKS.md).
