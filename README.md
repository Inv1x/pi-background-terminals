# pi-background-terminals

Session-scoped background terminals for [Pi](https://github.com/earendil-works/pi). Requires Pi 1.4.0 or newer; development dependencies and the lockfile pin that tested floor. This includes the corrected startup and system-prompt behavior for extension-triggered background completion runs.

## Features

- `bg_start`, `monitor`, `bg_status`, `bg_list`, and `bg_kill` tools, sharing at most eight running processes.
- Instrumented monitors with visible periodic progress, failed-item accounting, fail-fast/continue-on-error policies, and optional cooperative per-item deadlines.
- No stdin surface: background commands receive EOF and cannot prompt interactively.
- Separate bounded stdout and stderr tails, plus best-effort private session-lifetime spill logs.
- Whole-tree termination: POSIX process groups or Windows `taskkill /T`, escalating to force termination.
- Model-visible completions at Pi's actionable turn/settlement boundaries, acknowledged after persistence to prevent duplicates, or submitted as an idle follow-up; hidden from the transcript, plus a selectable running-count footer status.
- A read-only two-pane `/ps` inspector—the sole detailed user-facing output surface—compatible with regular and fullscreen TUI modes.
- Strict-preferred JSON Schema tool sampling where the active provider supports it.
- Cleanup of all processes and temporary logs on session shutdown or reload.

## Install

From npm:

```bash
pi install npm:@inv1x/pi-background-terminals
```

For local development, install dependencies and register the absolute package path persistently so `/reload` can rediscover it:

```bash
npm install
pi install /absolute/path/to/pi-background-terminals
```

Use `pi -e .` only for a temporary smoke test. Pi supplies `@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`, and `typebox` as unbundled host peer dependencies.

## Usage

Ask Pi to start a long-running command, for example:

```text
Start npm run dev in the background and continue with the implementation.
```

Use `/ps` to inspect live stdout/stderr or kill a terminal interactively. Completed terminals remain there for exactly five minutes after settlement, then disappear without disturbing selection of another terminal. The inspector uses `Up`/`Down` to select terminals, `g`/`G` to jump to the first/last terminal, `j`/`k` to scroll output, `t` to switch stdout/stderr, `x` to kill a running terminal, `r` to refresh, and `Esc`, `Ctrl+C`, or `q` to close. With `pi-ui-customization` loaded, editor footer navigation can use `Up`/`Down` to select the running-terminal footer row and `Enter` to open the same view; its accent color is preserved while selected. The model can use `bg_status`, `bg_list`, and `bg_kill` directly. Prefer Pi's regular shell tool for quick commands.

## Monitored batch commands

Use `monitor` instead of `bg_start` for finite commands that emit structured progress. It returns immediately with a normal `bt-*` ID. Progress/final reports are visible in the transcript and delivered to the agent; a live TUI widget and `/ps` show progress while the agent is busy. Ordinary `bg_start` completions remain transcript-hidden.

| Argument | Default | Meaning |
| --- | --- | --- |
| `command`, `title` | Required | Shell command and short label |
| `working_dir` | `null` | Current working directory |
| `interval_seconds` | `30` | Periodic report interval, including unchanged progress |
| `timeout_seconds` | `1800` | Extension-enforced whole-command timeout |
| `error_policy` | `fail-fast` | Or `continue-on-error` |
| `item_timeout_enabled` | `false` | Enable producer-enforced per-item deadlines |
| `item_timeout_seconds` | `120` | Item deadline when enabled; setting this alone does **not** enable it |

Durations must be finite, at least one second, and safely representable in milliseconds. Interval may exceed the overall timeout. The overall timeout starts when the child spawns, never resets on progress, and terminates the whole process tree. Settlement is reported without waiting for another interval (subject to normal process/output cleanup). Cancellation with `bg_kill` is `killed`; a timeout is `failed`.

### Structured stdout protocol

Emit newline-delimited JSON with the exact `@@monitor ` prefix at the start of a stdout line:

```text
@@monitor {"type":"progress","completed":30,"total":100,"message":"Processing documents"}
@@monitor {"type":"failure","item":"31","message":"Validation failed"}
@@monitor {"type":"failure","item":"61","reason":"timeout","message":"Exceeded 120 seconds"}
```

Other stdout and all stderr remain ordinary logs; error-looking prose is not a failure event. Raw event lines remain inspectable in captured output. The last event may omit its trailing newline. Event fields are strict: unknown fields/types, malformed JSON, invalid counts, and oversized events stop the monitor as protocol errors, regardless of error policy.

- `completed` is a cumulative count of **processed items, including failures**, and must not move backward. Failure events do not increment it; the producer reports the updated count.
- `total` is optional; once supplied it is fixed and must not be exceeded. Counts are nonnegative safe integers. Exit zero with a known incomplete total is still failed.
- `message` is optional (at most 1,024 UTF-8 bytes). Failure `item` is a required nonempty string (at most 256 UTF-8 bytes); optional `reason` accepts only `timeout`.
- A protocol line is at most 16 KiB. Large ordinary log lines do not consume unbounded parser memory.
- No completion event is needed: process settlement determines completion. A successful command with no progress events is allowed and explicitly says “progress not reported”.

**`fail-fast`** records the first failed item and terminates the command. Termination is asynchronous, so the producer must also stop itself if it needs a strict stop-before-next-item guarantee. **`continue-on-error`** lets the producer continue, retaining all distinct failed identities; it does not make an arbitrary script recover from errors. Any reported failure makes the final status failed, even when the process exits zero.

Failure reports show up to ten identities, with diagnostics and a private JSONL log for the complete list when available. Repeated failures for one identity preserve its first record and count once. Safety limits are 10,000 distinct identities and 10 MiB of failure JSONL, sharing the existing session spill budget. Without working log storage, ten records can be preserved in the preview. If further identities cannot be preserved, the task stops with an explicit failure-accounting error and reports the recorded count as incomplete rather than claiming an exact total. Failure logs and settled monitor records expire five minutes after settlement or at session shutdown/reload. Cap/budget exhaustion preserves the pointer to already-recorded failures; a failed append is rolled back to its last committed JSONL boundary before that pointer is offered.

### Optional per-item deadlines require cooperation

The monitor exports these child-only environment variables, overriding ambient values:

```text
PI_MONITOR_ERROR_POLICY=fail-fast|continue-on-error
PI_MONITOR_ITEM_TIMEOUT_ENABLED=true|false
PI_MONITOR_ITEM_TIMEOUT_SECONDS=120
```

**The command must implement item deadlines and cancellation.** The extension cannot cancel one operation inside an arbitrary shell command and skip to the next. On timeout the producer must cancel and await cleanup, report the failed item with `reason: "timeout"`, then stop or continue according to policy. A bare `Promise.race` that leaves timed-out work running is not sufficient. Per-item deadlines are independent of the extension-enforced overall timeout.

A runnable, cross-platform Node producer is included at [`examples/monitor-batch.mjs`](examples/monitor-batch.mjs). It reads all three settings, uses an abort-aware operation, awaits cancellation before advancing, reports processed counts and timeout identities, and returns a nonzero exit status on any failure. From this repository (or the installed package directory), call:

```json
{
  "command": "node examples/monitor-batch.mjs",
  "title": "Batch progress demo",
  "working_dir": null,
  "interval_seconds": 1,
  "error_policy": "continue-on-error",
  "item_timeout_enabled": true,
  "item_timeout_seconds": 1
}
```

Item `31` intentionally takes 1.5 seconds, so this example times it out, processes item `32`, and finishes failed with item `31` identified. Omit item-timeout settings to run all three items successfully with deadlines disabled. Replace the example operation with work that genuinely honors its `AbortSignal`.

Intervals govern report creation, not interruption of a streaming agent response: active-run reports wait for safe boundaries, idle reports wake the agent with a follow-up, and undelivered progress coalesces to the latest snapshot. Final reports supersede pending progress. At five-minute terminal expiry, unacknowledged monitor reports are replaced by one bounded, visible session-wide summary of expired reports and unsuccessful outcomes, rather than retaining deleted log pointers or accumulating reports indefinitely. Live TUI state updates independently; aborted/error boundaries do not automatically restart the agent. Monitors share all terminal limits, shell permissions, no-stdin behavior, retention, and shutdown cleanup described below.

## Completion delivery and caching

During an active run, completed output is proposed as a hidden structural message at `turn_end` or `agent_before_settle`, requesting one next model response without changing steering/follow-up queues. A proposal is acknowledged only after it appears in the session branch, so validation failures or another extension replacing the proposal cannot silently lose output. Idle exits submit a follow-up to wake Pi. Synchronous submission failures remain eligible for retry, but Pi's send interface does not report later asynchronous failures back to this extension, so eventual persistence of an idle follow-up is not guaranteed. Tool calls that return a terminal's final state consume that result instead of duplicating the notification.

An aborted/error boundary never forces another response; undelivered results remain pending until the next user-initiated run or an explicit status/kill observation. Session shutdown still discards pending results and stops all terminals.

For long idle waits, Pi can warm eligible prompt caches for up to 30 minutes between runs with global `cacheWarming: "idle"`. This is the default since Pi 1.5.1; Pi 1.4.0 defaults to `"streaming"`, which stops warming after Pi settles even when a background command continues. Refresh requests incur usage and are subject to Pi's cost checks. This extension never enables or forces cache warming.

## Safety and limits

Commands execute through `/bin/sh -c` on POSIX and `cmd.exe /d /s /c` on Windows with your user permissions. This package is process management, not a sandbox. At most 32 running-or-retained terminals are tracked; new starts are rejected at that safety limit rather than evicting a record before its five-minute TTL. In-memory capture retains the latest 2 MiB per stream per terminal. Best-effort spill files have a 256 MiB per-stream and 512 MiB session-wide safety cap; `/ps` identifies when earlier output is unavailable. A settled terminal and its spill resources are deleted five minutes after `settledAt`, while running terminals remain tracked until settlement or session shutdown.

Background children do not receive Pi's session-specific `PI_SESSION_ID`, `PI_SESSION_FILE`, `PI_PROVIDER`, `PI_MODEL`, or `PI_REASONING_LEVEL` values by default. They still inherit ordinary ambient variables, including Pi CLI/RPC process markers `AI_AGENT=pi` and `PI_CODING_AGENT=true` when those are present. Do not treat either marker as a secret or a sandbox boundary.

POSIX process groups are reaped after the root closes and again at shutdown. On Windows, `taskkill /T` is best effort while the root PID exists; descendants that outlive it cannot be reaped reliably without Job Objects, which Pi does not currently expose.

## Optional pi-ui-customization integration

The package works without `pi-ui-customization`. When it is present, this extension emits `pi-ui-customization:status-options` with `{ key: "background-terminals", preserveSelectedColors: true }` and listens for `pi-ui-customization:activate-status` with `{ key, sessionId }`. The constants and payload interfaces are exported as `UI_CUSTOMIZATION_STATUS_OPTIONS_EVENT`, `UI_CUSTOMIZATION_STATUS_ACTIVATION_EVENT`, `UIStatusOptionsEvent`, and `UIStatusActivationEvent` so integrations do not duplicate the contract.

## Development

```bash
npm run verify
npm pack --dry-run
npm audit
```

## Versioning

Run `npm run changeset` for each user-facing change and commit the generated `.changeset/*.md` file. To prepare a release, run `npm run release:status` and then `npm run release:version`; Changesets consumes the pending files and updates `package.json`, `package-lock.json`, and `CHANGELOG.md`. These commands do not publish to npm or create a GitHub Release.

## Credits

The tools and `/ps` experience are based on the [`background-terminals`](https://github.com/davis7dotsh/my-pi-setup/tree/main/extensions/background-terminals) extension from `davis7dotsh/my-pi-setup`; this package replaces its Effect runtime with plain TypeScript lifecycle management.

## License

MIT
