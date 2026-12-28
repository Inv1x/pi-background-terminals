# Changelog

## 0.4.0

### Minor Changes

- 1436ec2: Add the `monitor` background task tool with visible periodic progress, bounded distinct failure accounting, fail-fast and continue-on-error policies, an overall deadline, and optional cooperative per-item timeout settings. Integrate monitor state with existing inspection, termination, retention, and lifecycle delivery; include a runnable abort-aware producer example.

### Patch Changes

- Preserve embedded quotes in Windows shell commands and keep the shell available for whole-tree termination when graceful cancellation fails.

## 0.3.0

### Minor Changes

- 4463a77: Raise the minimum supported Pi version to 1.4.0 and pin the development SDK and lockfile to that release. Older Pi hosts are no longer supported. This baseline includes corrected startup, queuing, and prompt preservation for extension-triggered completion runs. Update tool-context and cancellation fixtures for current Pi contracts and verify the dependency tree in CI.

## 0.2.0

### Minor Changes

- Require Pi 0.87.1 and deliver active-run completions through actionable turn/settlement boundaries. Acknowledge only committed messages, preserve exactly-once idle delivery and tool observation, and avoid continuing cancelled/error runs. Add real ExtensionRunner coverage for rejected drafts and document optional idle cache warming.

### Patch Changes

- c013d9d: Avoid output materialization in footer updates, queue bounded completion payloads without spill paths, and keep delayed completion delivery safe after terminal retention expires.
- 7d90a14: Keep background tool and completion transcript rows metadata-only, make `/ps` the detailed output surface, retain settled terminals for five minutes, and harden manager lifecycle, snapshots, input validation, and terminal rendering.
- 45e288b: Adopt Changesets for version and changelog management.

All notable changes to this project are documented here.

## [Unreleased]

### Fixed

- Made manager initialization synchronous and session-generation-safe, detached snapshots atomically, froze forced settlements, hardened working-directory validation and Unicode sanitization, and centralized unknown-terminal checks.
- Fixed Kitty-protocol literal shortcuts and duplicate output wrapping in `/ps`.
- Made `bg_start.working_dir` required-but-nullable so Codex/OpenAI strict tool-schema validation accepts the tool.

### Added

- Pi 0.84.1 extension-boundary, reload/shutdown cleanup, completion-delivery race, output-padding, environment privacy, and fullscreen `/ps` coverage.
- Strict-preferred constrained sampling for all tools and schema-level non-empty `bg_kill.ids` validation.
- Typed exports and documentation for the optional `pi-ui-customization` status event contract.
- Repository/npm metadata, CI, and a prepack verification gate.

### Changed

- Made all background tool transcript rows metadata-only, hid model-visible completion follow-ups, and made historical completion rendering compact and expansion-invariant.
- Retain settled terminals in `/ps` for exactly five minutes from settlement, then clean their timers, listeners, and spill resources while preserving inspector selection; the independent tracking safety limit rejects starts instead of evicting early.
- Updated Pi/TUI development hosts to 0.84.1 and aligned TypeBox with Pi's 1.3.7 host version. Pi/TUI/TypeBox remain unbundled peer dependencies.
- Render completion output literally after control-sequence sanitization instead of interpreting arbitrary process text as Markdown.
- Honor Pi's custom-message `outputPad` setting and size `/ps` within regular and fullscreen overlays.
- Remove Pi session/model metadata from background child environments while preserving ordinary inherited variables such as `AI_AGENT` and `PI_CODING_AGENT`.

## [0.1.0] - 2026-08-10

- Initial package release with session-scoped background process management and the `/ps` inspector.
