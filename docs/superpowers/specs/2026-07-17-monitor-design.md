# Structured-output background monitor

Status: approved by the user, including cooperative per-item timeouts. Date: 2026-07-17.

## Intent and agreed direction

Add a special background task exposed through a `monitor` tool. It launches a shell command and periodically tells the calling agent and the user how work is progressing, without blocking the tool call. The user selected launching work (rather than watching existing work), and structured command output (rather than a separate polling command).

Requested defaults: report interval 30 seconds; timeout 1,800 seconds. Report final settlement immediately rather than waiting for the next interval. Support stopping on the first item failure and continuing while retaining all failed-item identities. Any item failure makes the overall result unsuccessful.

The existing extension owns session-scoped processes, output capture, termination, completion delivery, and `/ps`. Ordinary completion messages are currently transcript-hidden. Monitors must explicitly add visible reports without changing ordinary terminals' behavior.

## Goals, non-goals, and constraints

Goals: useful bounded progress summaries, exact failure identities within documented retention limits, truthful final status, and existing lifecycle guarantees. Reuse existing process supervision, running/tracked limits, output/spill limits, five-minute settled retention, and session cleanup. A monitor occupies one of the existing eight running slots; it is not an extra process pool.

Non-goals: watching external work, progress-check subprocesses, executing an item list on the user's behalf, retries, interactive input, persistence across reload, and inferring progress or errors from arbitrary prose/stderr.

Anti-goals: calling a task successful despite reported failures; allowing progress delivery to interrupt an active model stream; unbounded report queues, event lines, or failure memory; duplicate final notifications; changing ordinary `bg_start` notifications.

## Approaches considered

1. Structured command output (selected). A cooperative command emits explicit events mixed with logs. Precise item failures and no periodic check processes, but commands need instrumentation.
2. Separate check command. Works with existing jobs/files/APIs but introduces probe failures, sampling ambiguity, and cannot itself control item execution. Not selected.

The user selected approach 1. They additionally requested an optional per-item timeout: disabled by default, 120 seconds when enabled, with a separate override for its duration. They selected following the error policy on item timeout: stop under fail-fast, skip the timed-out item and continue under continue-on-error. The precise protocol and other defaults below are proposed engineering choices, not additional user requirements.

## Tool and lifecycle

Expose `monitor` with `command`, `title`, nullable `working_dir`, `interval_seconds` (default 30), `timeout_seconds` (default 1800), and `error_policy` (`fail-fast`, default, or `continue-on-error`). Also expose `item_timeout_enabled` (default false) and `item_timeout_seconds` (default 120). Setting a duration alone does not enable per-item timeouts. Normalize omitted optional arguments consistently with the existing strict-preferred schema boundary. Require finite positive seconds with a practical minimum of 1 second; interval may exceed timeout.

The call returns promptly with a normal terminal ID and effective configuration. Existing `bg_status`, `bg_list`, `bg_kill`, and `/ps` can inspect or stop it. Snapshots and tool results expose its monitor configuration, latest progress, failure count, and termination reason. Ordinary terminal snapshots remain compatible.

The timeout is measured from successful process start, not from last progress. At timeout terminate the whole process tree using existing escalation and settle unsuccessfully with reason `timeout`. Explicit cancellation remains `killed`; reported item failure and process failure are `failed`. Do not introduce a new top-level terminal status just for timeout. Clear timers/listeners during settlement and disposal. Timer and exit races must result in one final report.

## Output contract

Only newline-delimited stdout lines beginning exactly `@@monitor ` are protocol candidates; stderr and other stdout lines remain ordinary logs. Preserve raw output in existing capture/spill for inspection. Parse incrementally across stream chunks, with an explicit bounded line buffer; never repeatedly parse the entire captured tail.

Two JSON event shapes (failure events may identify an item timeout with `reason`):

```text
@@monitor {"type":"progress","completed":30,"total":100,"message":"Processing documents"}
@@monitor {"type":"failure","item":"31","message":"Validation failed"}
@@monitor {"type":"failure","item":"61","reason":"timeout","message":"Exceeded 120 seconds"}
```

`completed` is the cumulative number of processed items (successful or failed), a nonnegative safe integer. `total` is optional, is a nonnegative safe integer, and must not be below `completed`. Progress must not move backward; once a total is known, it remains fixed. A progress message is optional bounded human-readable context. Failure events use a required nonempty string item identity and optional bounded diagnostic message. Repeated failures for the same item retain the identity once; the failure count is the count of distinct failed items. A failure event does not increment `completed`: the producer supplies the cumulative count. Until the first progress event, report elapsed time and "progress not reported", not an invented count. No completion event is required: process settlement is authoritative.

A final unterminated stdout line is parsed on stream close. Malformed, oversized, or semantically invalid prefixed events are protocol errors, not ignored logs: stop the monitor and report a protocol failure regardless of item error policy. Exact byte/field bounds and parser module organization are left to the builder, and must be documented and tested.

## Error policies

`fail-fast`: on the first valid item-failure event, record the item and request whole-tree termination immediately. Final status is failed, not a user cancellation. Include the failed identity and reason. A notification cannot guarantee that no subsequent item has already started: stdout delivery and process termination are asynchronous. Producers requiring an exact stop-before-next-item guarantee must also stop themselves.

`continue-on-error`: record failures and allow the command to continue. The producer must itself be capable of continuing after item errors; the monitor cannot force an arbitrary script past a failing operation. A zero exit code with any reported failures is still failed overall. A nonzero exit/spawn error is always failed, even without item events. This policy does not suppress protocol errors, timeout, or cancellation.

Successful completion requires zero exit status, no item failures, no protocol failure, and no timeout/cancellation. If a reported total exists, final completed count must equal it; otherwise report incomplete progress as failure, even with exit code zero. A successful command with no progress events is allowed, but explicitly reports that no progress was supplied.

### Optional per-item timeouts

Per-item timeouts follow the selected error policy. A timed-out item is recorded as a failure with its exact identity and reason `timeout`. Under fail-fast the task stops; under continue-on-error the timed-out operation must be cancelled and the producer advances to the next item. A timed-out item counts as processed when the producer next reports its cumulative progress. Any item timeout makes the final result unsuccessful, even if all remaining items succeed.

Because the selected architecture launches an arbitrary cooperative command, the command—not this extension—must enforce each item's deadline and cancel that item's operation. Merely observing an item-start event cannot safely skip an operation inside an arbitrary shell process. Do not imply generic enforcement or add an item scheduler to this feature.

Proposed configuration contract: inject `PI_MONITOR_ERROR_POLICY` (`fail-fast` or `continue-on-error`), `PI_MONITOR_ITEM_TIMEOUT_ENABLED` (`true` or `false`), and `PI_MONITOR_ITEM_TIMEOUT_SECONDS` (effective duration, default `120`) into the monitor child environment, overriding ambient values for those keys. The instrumented command reads them and implements the deadline with whatever cancellation its operations require. These keys are separate from the existing session-specific metadata stripped from child environments. Tool documentation and examples must explicitly describe this cooperative requirement, and show a producer that cancels timed-out operations before advancing; a bare Promise.race that leaves the operation running is insufficient.

The monitor records timeout events and applies the normal error policy; it cannot verify that arbitrary producer code actually enforces deadlines. The overall monitor timeout remains an independent, extension-enforced 1,800-second default. Expose both settings distinctly in tool results and the inspector. No new start/finish event types are necessary for this cooperative version.

## Reports and delivery

Every interval while running, produce a compact report containing ID/title, elapsed time, latest completed/total if known, latest message, distinct failure count, and bounded failed-item details. Report even if progress has not changed, so stalled jobs remain visible. Do not synthesize intermediate ticks if the event loop was delayed.

The final report is generated as soon as process supervision settles and includes status, termination reason/exit code, last progress, and failure summary. Existing termination/output-flush grace can delay this slightly after process exit. It replaces any pending progress report for that monitor; no progress follows final settlement.

Deliver reports as visible custom messages with a compact renderer; provide progress and failure information in `/ps` as well. Agent-visible reports use the extension's existing boundary-aware delivery semantics: inject at actionable successful boundaries during active runs, or wake an idle agent with a follow-up. Thus interval means report creation time, not a promise of interrupting the agent at that exact wall-clock instant. UI state refreshes promptly even while agent delivery waits. Aborted/error boundaries must not automatically restart the agent.

Coalesce undelivered progress to the newest snapshot per monitor; bound queue size by tracked monitors, not elapsed intervals. Monitor reports expire with their terminal records after five minutes. Unacknowledged expired reports are replaced with one bounded, visible session-wide expiry summary (recorded report count and unsuccessful count); no deleted failure-log pointers are retained. This review-time engineering choice keeps pending monitor payloads bounded by tracked records plus one summary without silently dropping expired results. Keep delivery identities distinct from terminal IDs so progress persistence/acknowledgement cannot consume a later final report. Explicit tool observation acknowledges the exact revision returned, not future revisions. Existing ordinary-terminal completion behavior remains unchanged.

## Failure retention and safety

Retain item failures in a bounded ledger with a bounded in-memory preview and an inspectable session-lifetime failure log when spill storage is available. Final summaries list failed identities when small, otherwise show a preview, recorded count, and the log location. The failure ledger follows existing private-log cleanup and settled retention.

Never silently discard identities and still claim complete failure accounting. If failure identity storage/deduplication hits its documented cap, or cannot preserve further identities, stop with an explicit failure-accounting error even under continue-on-error. Preserve the existing valid-prefix failure-log pointer on cap/budget exhaustion. After a failed append, restore the last committed byte boundary before advertising that pointer; otherwise explicitly mark the log unavailable. Work already processed and the recorded failures remain inspectable. Do not claim an exact distinct total after the cap prevents verifying it. Exact storage mechanism and cap values are left to the builder.

Treat emitted strings as untrusted terminal content: sanitize UI rendering, bound report sizes, and do not interpret ANSI/control sequences as UI commands. Commands retain current user permissions and no-stdin behavior; this is not a sandbox.

## Verification expectations

Cover split chunks, multiple lines per chunk, Unicode, final unterminated lines, ordinary logs, invalid/oversized events, monotonic counts, fixed totals, duplicate failures, failure bounds, fail-fast termination, continue-on-error with zero/nonzero exit, incomplete final progress, timeout/cancellation/exit races, unchanged progress ticks, timer cleanup, shared limits, and existing terminal regressions.

Per-item timeout tests must cover disabled defaults, enabled default of 120 seconds, duration override not implicitly enabling the feature, child configuration isolation, timeout failure identity/reason, and both error policies with a cooperative fixture that cancels its timed-out work. Distinguish item timeout failures from the independently enforced overall timeout.

Delivery tests must cover visible periodic/final rendering, active-run versus idle delivery, abort behavior, coalescing, persistence acknowledgement, tool observation revision races, and exactly one final result. Validate with the repository verification suite and add a user-facing Changeset plus README examples showing an instrumented command and both policies.

## Approval

The user approved this design, including the proposed protocol, fail-fast default, explicit accounting/completeness failures, and cooperative per-item timeout configuration contract. Implementation planning may proceed. No product code has been changed during design.
