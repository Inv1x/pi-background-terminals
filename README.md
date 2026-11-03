# pi-background-terminals

Session-scoped background terminals for [Pi](https://github.com/earendil-works/pi). Requires Pi 1.4.0 or newer; development dependencies and the lockfile pin that tested floor. This includes the corrected startup and system-prompt behavior for extension-triggered background completion runs.

## Features

- `bg_start`, `bg_status`, `bg_list`, and `bg_kill` tools, with at most eight running processes.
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

## Completion delivery and caching

During an active run, completed output is proposed as a hidden structural message at `turn_end` or `agent_before_settle`, requesting one next model response without changing steering/follow-up queues. A proposal is acknowledged only after it appears in the session branch, so validation failures or another extension replacing the proposal cannot silently lose output. Idle exits submit a follow-up to wake Pi. Synchronous submission failures remain eligible for retry, but Pi's send interface does not report later asynchronous failures back to this extension, so eventual persistence of an idle follow-up is not guaranteed. Tool calls that return a terminal's final state consume that result instead of duplicating the notification.

An aborted/error boundary never forces another response; undelivered results remain pending until the next user-initiated run or an explicit status/kill observation. Session shutdown still discards pending results and stops all terminals.

For long idle waits, you can optionally set global `cacheWarming: "idle"` in Pi settings. Default `"streaming"` warming stops after Pi settles, even when a background command continues. Idle warming makes additional paid model requests only for eligible caches, follows Pi's cost checks, and has a bounded safety horizon (30 minutes in Pi 1.4.0). This extension never enables or forces it.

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
