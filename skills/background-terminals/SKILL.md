---
name: background-terminals
description: Run and manage long-lived shell commands in background terminals. Use for dev servers, watchers, streaming builds, and other commands that should keep running while the agent continues working.
---

# Background Terminals

Use `bg_start` for arbitrary long-running commands (servers/watchers), `monitor` for finite instrumented batch commands needing periodic progress, and regular `bash` for quick commands.

## Start

Call `bg_start` with:

- `command`: shell command to run
- `title`: short recognizable label
- `working_dir`: project directory when different from the current directory

Background commands receive no stdin. Never use them for interactive prompts.

After starting, continue useful work instead of polling. The terminal sends one model-visible completion message when it exits; that message stays hidden from the user's transcript.

## Monitor an instrumented batch

Call `monitor` with `command`, `title`, and optional `working_dir`. Defaults: `interval_seconds: 30`, overall `timeout_seconds: 1800`, `error_policy: "fail-fast"`, `item_timeout_enabled: false`, `item_timeout_seconds: 120`. All durations must be finite and at least one second. A duration override alone does not enable item timeouts.

The command must emit stdout lines like:

```text
@@monitor {"type":"progress","completed":30,"total":100}
@@monitor {"type":"failure","item":"31","message":"Validation failed"}
```

`completed` counts processed items including failures; failures do not increment it automatically. Counts cannot go backward; an optional total becomes fixed. Process exit determines completion. Malformed events fail the monitor. Bounds: 16 KiB per event line, 256 UTF-8 bytes per item identity, 1,024 bytes per message. Ordinary stdout/stderr are only logs.

- `fail-fast` records the first item failure and terminates the command. The producer must also stop itself for a strict stop-before-next-item guarantee.
- `continue-on-error` lets a cooperative producer proceed, retaining distinct failed-item identities. Any item failure still makes the final result unsuccessful, even with exit zero. An incomplete reported total is also unsuccessful.
- Optional item deadlines are **enforced by the command**, not the monitor. Read `PI_MONITOR_ERROR_POLICY`, `PI_MONITOR_ITEM_TIMEOUT_ENABLED`, and `PI_MONITOR_ITEM_TIMEOUT_SECONDS`; cancel and await cleanup of a timed-out operation, emit a failure with `reason: "timeout"`, then follow the error policy. Never claim setting arguments alone can time out individual operations in an arbitrary script. Do not use a bare Promise.race that leaves work running.
- The separate overall timeout is extension-enforced and terminates the whole process tree.

Continue useful work after launch. Reports arrive visibly and in model context at safe boundaries (or wake an idle agent), while a live TUI widget and `/ps` update independently. Pending progress coalesces; final settlement reports without waiting for the next interval. Aborted/error boundaries do not restart the agent. Use the existing inspection/kill tools with the returned `bt-*` ID.

Up to ten failure identities appear in reports; the private failure log records the complete list when available. Limits are 10,000 distinct failures and 10 MiB of failure JSONL within the shared disk budget. Inability to preserve further identities stops the monitor with explicit incomplete accounting. Logs expire five minutes after settlement or at shutdown/reload. Unacknowledged monitor reports expire with their records and are replaced by one bounded, visible expiry-count summary. Already-recorded failure log prefixes remain inspectable when accounting limits stop further recording. Monitors share all ordinary terminal limits and no-stdin rules.

For a runnable cooperative producer, see `../../examples/monitor-batch.mjs` relative to this skill directory; it demonstrates abort-aware per-item deadlines and both policies. Run it with `node /absolute/path/to/monitor-batch.mjs` from any working directory.

## Inspect and stop

- Use `bg_status` only when current output or status is needed.
- Use `bg_list` to inventory all tracked terminals.
- Use `bg_kill` when a process is no longer needed or is stuck; termination continues even if the tool wait is aborted.
- Tell the user they can open `/ps` to inspect live output and kill terminals interactively.

Prefer meaningful titles and avoid starting duplicate servers or watchers. Tool output remains available to the model, while transcript rows stay metadata-only and cannot expand with Ctrl+O. `/ps` is the detailed user-facing surface: it shows retained tails and links a private complete spill log when one is available. Settled terminals and spill resources remain there for five minutes; spill failures or safety budgets can make earlier output unavailable. Terminals are session-scoped and are stopped during shutdown or reload.
