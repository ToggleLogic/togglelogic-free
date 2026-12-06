# Design — Owner-pin task lifetime

Status: **design, built in Free 2.5.0-rc.1**. Baseline: Free 2.4.2-rc.1
(`v2.4.2-rc.1`). Related: the per-task owner-pins design in this folder (pin
scopes, the `pins` block, the decision order) and the owner-pins v2 schema
(`schemas/owner-pins.v2.schema.json`).

## 1. Requirement (owner, 2026-12-06)

> "When I pin a task, after that task is completed, it goes back to
> ToggleLogic and ToggleLogic makes the decision."

An owner pin may last for **one task**. When that task completes, routing
returns to ToggleLogic's normal precedence (configured routes, labels, the
licensed routing seam, the host default) with no action by the owner.

## 2. Pin lifetime

A pin may say how long it lasts:

| `lifetime` | Meaning |
|---|---|
| `"task"` | The pin ends when the task it was set for completes (§3). |
| `"sticky"` | Behaviour before 2.5.0: the pin holds until it is removed, set inactive, or `expires_at_ms` passes. |

- A pin with no `lifetime` field takes the deployment default,
  `ownerOverride.defaultPinLifetime` (`"task"` or `"sticky"`). The public
  default is **`"sticky"`**, so an existing deployment behaves exactly as before.
- A `lifetime` value that is neither `"task"` nor `"sticky"` is read as
  `"task"` (the shorter lifetime; a typo can never make a pin last longer).
- `expires_at_ms` still applies to a task pin and wins when it is earlier: an
  expired pin is not applied, whatever its lifetime.
- The v2 schema gains two optional pin fields: `lifetime` and `session_key`
  (§3.1). `togglelogic-pin set` gains `--lifetime task|sticky` and
  `--session <key>`.

## 3. What "the task" is

### 3.1 The covered run

- **All-tasks pin (`all`).** The pin covers the **first owner run that starts at
  or after `set_at_ms`**. When the pin carries the optional `session_key` (the
  session where the owner set it; the consumer that writes the file may record
  it), only a run in that session can be the covered run. Without it, the first
  owner run in any session is.
- **Task pin (`task:<label>`).** The pin covers the **first run carrying that
  label** at or after `set_at_ms` (the label match is the existing per-task
  lookup; a task pin is only offered to a run that carries its label).
- **Owner run.** A run whose host `trigger` is `"user"` or absent. The host sets
  `trigger: "user"` for chat and command turns
  (OpenClaw 2026.11.4 `dist/agent-command-Cw6aC7z7.mjs:3386`,
  `dist/attempt-execution.runtime-CtQJN-nW.mjs:336`) and `"cron"` for scheduled
  runs (`dist/server-cron-Odn3zH8I.mjs:643`); the trigger set is
  `cron | heartbeat | user` plus `event` (`dist/hook-types-N0LQ0G64.mjs:115`).
  A heartbeat, event or other non-owner run neither takes nor uses a task pin
  that has not been taken (pins block reason `awaiting_owner_run`).
- **Binding.** The covered run is recorded ("bound") when the pin tier wins for
  it: its `runId`, `sessionKey` and the time. A pin that is outranked by the
  owner's own `/model` pick is not taken by that run.
- **Same run, again.** The host re-runs `before_model_resolve` for each
  fallback candidate of the same run (`dist/embedded-agent-hzz8ScJH.mjs:6051`;
  the run-entry hook covers candidate 0, `dist/run-entry-BjgFbPPp.mjs:273-305`).
  A decision with the covered run's `runId` keeps the pin.
- **Child runs.** A run whose session key is a sub-agent session
  (`…:subagent:…`, the host's own test: `isSubagentSessionKey`,
  `dist/session-key-CSDERtm3.mjs:295-297`) that starts while the covered run is
  still open inherits the pin. The hook context carries no parent run id
  (`PluginHookAgentContext`, `dist/config-contracts-D7h9bUbN.d.ts:13341`), so
  "while the covered run is open" is the link. Other runs in other sessions
  while the covered run is open route normally (pins block reason
  `bound_to_other_run`).
- **Scheduled runs (R1, unchanged).** A run with trigger `"cron"` never takes an
  owner pin of any scope or lifetime (2.4.2-rc.1 rule,
  `owner_pin_skipped_scheduled_run`). A cron run never binds or consumes a task
  pin.

### 3.2 "Completes"

Free uses only signals it already receives. It does **not** register
`agent_end`.

| Signal | Host evidence | Meaning |
|---|---|---|
| `reply_payload_sending` with `kind: "final"` and the covered run's `runId` (or, when no `runId` is supplied, its `sessionKey`) | event `{ payload, kind, channel?, sessionKey?, runId? }`, `kind ∈ "tool" \| "block" \| "final"` (`dist/config-contracts-D7h9bUbN.d.ts:6861`, `:14295`); dispatched with the run's `runId` (`dist/deliver-prepare-BU7s32jr.mjs:30-43`, `:119-133`) | Final reply delivered → **`task_complete`**. |
| `llm_output` for the covered `runId` | fired once per run attempt when the attempt settles, with `lastAssistant` (`dist/builtin-openclaw-CslO-Opu.mjs:3031-3053`; event type `:14086` of the d.ts) | `lastAssistant.stopReason` `error`/`aborted`/`timeout` → the run failed; any other stop → it ended. If no final reply follows within a grace period (2 min) and no new attempt of the same run starts, the pin is released: **`task_failed`** after a failure, **`task_complete`** (detail `ended_without_reply`) otherwise. A new `before_model_resolve` for the same run (a fallback attempt) cancels the pending release. |
| next owner run start | the routing hook itself | An owner run with a new `runId` in the covered run's session, while the pin is still bound, means the covered run ended without a signal Free saw. The pin is released before that run is routed: `task_complete` if Free saw the run end cleanly, otherwise `task_failed` with detail `completion_unobserved`. |

`message_sending` is not used: it cannot tell a final reply from a streamed
block, and the host does not yet pass `runId` on that path
(`dist/config-contracts-D7h9bUbN.d.ts:13755`).

### 3.3 Lapse

If no owner run takes the pin within `ownerOverride.taskPinStartWindowMinutes`
of `set_at_ms` (default **30**), the pin **lapses** and is released (reason
`lapsed`). Lapse is found by the next decision or by the plugin's one-minute
sweep timer, whichever comes first.

## 4. Release

- **Free never writes the consumer's pin file.** It records the release in its
  own state file, `ownerOverride.lifetimeStatePath` (default
  `~/.openclaw/togglelogic/owner_pin_lifetime.json`), keyed by **scope +
  `set_at_ms`**. A new pin (new `set_at_ms`) is a new key and is not affected.
  From then on Free treats the released pin as not active.
- **Audit.** One `owner_pin_released` event per pin:
  `{ scope, model_ref, set_at_ms, reason: task_complete | task_failed | lapsed, detail? }`.
  (`model_ref` is the pin's ref, or its family for a family pin.)
- **Consumer notify.** When the owner-override ask is enabled
  (`features.ownerOverrideAsk.enabled` and `ownerOverride.askConsumer`), Free
  runs the consumer once per pin with
  `{ "reason": "pin_released", "release_reason", "scope", "model_ref", "set_at_ms", "detail"? }`.
  The consumer tells the owner in one plain line and clears its own file. The
  payload deliberately has no `override_model` key, so a consumer written for
  the switch-back ask ignores it.
- **Exactly once.** The release record is written before the audit event and
  the notify; a second release attempt for the same key does nothing.
- **Next decision.** It routes exactly as if no pin existed. Its routing record
  carries `pinReleasedPrior: { note: "pin_released_prior", pins: [{ scope, set_at_ms, reason }] }`
  and its `pins` block reports the scope `not_applied` / `pin_released`. Both
  stay on every record while the released pin is still in the consumer's file.
- **The switch-back ask** (message_sending) is not sent for a task-lifetime pin:
  the release notify replaces it.

## 5. Fail safe

- **Cannot tell** (lifetime state unreadable or corrupt): the pin is released
  at the next owner run start (`task_failed`, detail `state_unreadable`) instead
  of being kept. If the release cannot be written to disk, it is kept in memory
  for the life of the process, so the pin still does not apply.
- **Gateway restart during the task.** Each process writes its own instance id
  into the binding. A bound, unreleased pin found with another instance id is
  released at the next owner run start: `task_failed`, detail `gateway_restart`.
- A run that never reaches the routing hook again, never replies and never
  ends cleanly is released by the next owner run in its session (§3.2) or, at
  the latest, by the sweep after its `llm_output`.

## 6. End-of-day ask (R3)

The end-of-day switch-back ask (not built here) then applies **only to sticky
pins with no expiry**: a task pin ends by itself and an expiring pin ends at
its expiry.

## 7. Replay

Replay runs with owner pins off (no live state), as before; pin records stay
not replayable. With `defaultPinLifetime: "sticky"` decisions are unchanged.

## 8. Configuration

```json
"ownerOverride": {
  "enabled": true,
  "statePath": "~/.openclaw/togglelogic/owner_model_override.json",
  "defaultPinLifetime": "sticky",
  "taskPinStartWindowMinutes": 30,
  "lifetimeStatePath": "~/.openclaw/togglelogic/owner_pin_lifetime.json"
}
```
