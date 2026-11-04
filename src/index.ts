/**
 * Background terminals — start long-running shell processes the model can
 * inspect and stop, but never write to (stdin is ignored at the OS level).
 *
 * Tools (for the LLM):
 * - bg_start: fire-and-forget spawn (command, title, working_dir). Max 8
 *   running at once. The model is notified exactly once when a process exits.
 * - bg_status: peek at one terminal's status + tail-truncated output.
 * - bg_list: list all tracked terminals (running and settled).
 * - bg_kill: SIGTERM→SIGKILL the whole process tree; returns final state.
 *
 * While ≥1 process runs, a selectable footer status shows the running count
 * and `/ps`. `/ps` opens one read-only, two-pane terminal inspector.
 *
 * Architecture: a plain TypeScript session runtime owns one process manager;
 * this file is the Pi API boundary. Node stream plumbing is callback-driven.
 */

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type {
	AgentBeforeSettleEvent,
	ExtensionAPI,
	ExtensionContext,
	ExtensionUIContext,
	Theme,
	TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";
import type { TerminalSnapshot } from "./domain.ts";
import type { TerminalManager } from "./manager.ts";
import {
	buildMonitorReport,
	buildMonitorStartResult,
	formatMonitorSummary,
	MONITOR_PROMPT_GUIDELINES,
	MONITOR_PROMPT_SNIPPET,
	MONITOR_TOOL_DESCRIPTION,
} from "./monitor-prompt.ts";
import { renderMonitorReportMessage } from "./monitor-renderer.ts";
import { validateMonitorConfig } from "./monitor-state.ts";
import type { MonitorConfig } from "./monitor-types.ts";
import {
	BG_KILL_PARAMETER_DESCRIPTIONS,
	BG_KILL_TOOL_DESCRIPTION,
	BG_LIST_TOOL_DESCRIPTION,
	BG_START_PARAMETER_DESCRIPTIONS,
	BG_START_PROMPT_GUIDELINES,
	BG_START_PROMPT_SNIPPET,
	BG_START_TOOL_DESCRIPTION,
	BG_STATUS_PARAMETER_DESCRIPTIONS,
	BG_STATUS_TOOL_DESCRIPTION,
	buildKillReport,
	buildStartResult,
	buildStatusResult,
	buildTerminalResultMessage,
	describeTerminal,
} from "./prompt.ts";
import {
	type CompletionResult,
	createCompletionDelivery,
} from "./result-delivery.ts";
import { renderTerminalResultMessage } from "./result-renderer.ts";
import {
	createTerminalRuntime,
	runTool,
	type TerminalRuntime,
} from "./runtime.ts";
import { sanitizeTerminalLine } from "./terminal-text.ts";
import { openTerminalInspector } from "./ui/ps.ts";
import {
	UI_CUSTOMIZATION_STATUS_ACTIVATION_EVENT,
	UI_CUSTOMIZATION_STATUS_OPTIONS_EVENT,
	type UIStatusActivationEvent,
	type UIStatusOptionsEvent,
} from "./ui-customization.ts";

export {
	renderTerminalResultMessage,
	type TerminalResultDetails,
} from "./result-renderer.ts";
export {
	UI_CUSTOMIZATION_STATUS_ACTIVATION_EVENT,
	UI_CUSTOMIZATION_STATUS_OPTIONS_EVENT,
	type UIStatusActivationEvent,
	type UIStatusOptionsEvent,
} from "./ui-customization.ts";

const STATUS_KEY = "background-terminals";

function stringValue(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function renderCompactMetadata(theme: Theme, label: string, summary = "") {
	const title = theme.fg("toolTitle", theme.bold(label));
	return new Text(
		summary
			? `${title} ${theme.fg("accent", sanitizeTerminalLine(summary))}`
			: title,
		0,
		0,
	);
}

function record(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === "object"
		? (value as Record<string, unknown>)
		: {};
}

function renderStartResult(
	result: { details?: unknown },
	_options: unknown,
	theme: Theme,
) {
	const details = record(result.details);
	const id = stringValue(details.id) || "terminal";
	const title = stringValue(details.title);
	return renderCompactMetadata(theme, id, title);
}

function renderStatusResult(
	result: { details?: unknown },
	_options: unknown,
	theme: Theme,
) {
	const details = record(result.details);
	const id = stringValue(details.id) || "terminal";
	const status = stringValue(details.status);
	return renderCompactMetadata(theme, id, status);
}

function renderListResult(
	result: { details?: unknown },
	_options: unknown,
	theme: Theme,
) {
	const value = record(result.details).terminals;
	const terminals = Array.isArray(value) ? value : [];
	const running = terminals.filter(
		(item) => stringValue(record(item).status) === "running",
	).length;
	return renderCompactMetadata(
		theme,
		"bg_list",
		`${terminals.length} tracked · ${running} running`,
	);
}

function renderKillResult(
	result: { details?: unknown },
	_options: unknown,
	theme: Theme,
) {
	const value = record(result.details).results;
	const results = Array.isArray(value) ? value : [];
	const statuses = [
		...new Set(
			results.map((item) => stringValue(record(item).status)).filter(Boolean),
		),
	];
	return renderCompactMetadata(
		theme,
		"bg_kill",
		`${results.length} terminal${results.length === 1 ? "" : "s"}${statuses.length > 0 ? ` · ${statuses.join(", ")}` : ""}`,
	);
}

const BgStartParams = Type.Object(
	{
		command: Type.String({
			description: BG_START_PARAMETER_DESCRIPTIONS.command,
			minLength: 1,
		}),
		title: Type.String({
			description: BG_START_PARAMETER_DESCRIPTIONS.title,
			minLength: 1,
		}),
		working_dir: Type.Union([Type.String(), Type.Null()], {
			description: BG_START_PARAMETER_DESCRIPTIONS.workingDir,
		}),
	},
	{ additionalProperties: false },
);

function prepareBgStartArguments(args: unknown): Static<typeof BgStartParams> {
	if (!args || typeof args !== "object" || Array.isArray(args)) {
		return args as Static<typeof BgStartParams>;
	}
	return { working_dir: null, ...args } as Static<typeof BgStartParams>;
}

const MonitorParams = Type.Object(
	{
		...BgStartParams.properties,
		interval_seconds: Type.Optional(
			Type.Number({
				minimum: 1,
				description: "Report interval in seconds; default 30",
			}),
		),
		timeout_seconds: Type.Optional(
			Type.Number({
				minimum: 1,
				description:
					"Extension-enforced whole command timeout; default 1800 seconds",
			}),
		),
		error_policy: Type.Optional(
			Type.Union(
				[Type.Literal("fail-fast"), Type.Literal("continue-on-error")],
				{
					description:
						"Default fail-fast; continue-on-error retains failures and finishes unsuccessfully",
				},
			),
		),
		item_timeout_enabled: Type.Optional(
			Type.Boolean({
				description: "Enable cooperative per-item deadlines; default false",
			}),
		),
		item_timeout_seconds: Type.Optional(
			Type.Number({
				minimum: 1,
				description:
					"Cooperative item deadline in seconds; default 120. Does not enable it.",
			}),
		),
	},
	{ additionalProperties: false },
);
function prepareMonitorArguments(args: unknown): Static<typeof MonitorParams> {
	if (!args || typeof args !== "object" || Array.isArray(args))
		return args as Static<typeof MonitorParams>;
	return {
		working_dir: null,
		interval_seconds: 30,
		timeout_seconds: 1800,
		error_policy: "fail-fast",
		item_timeout_enabled: false,
		item_timeout_seconds: 120,
		...args,
	} as Static<typeof MonitorParams>;
}
async function prepareStart(
	params: Static<typeof BgStartParams>,
	ctx: Pick<ExtensionContext, "cwd">,
) {
	const command = params.command.trim();
	if (!command) throw new Error("command must not be empty.");
	const cwd = path.normalize(path.resolve(ctx.cwd, params.working_dir ?? "."));
	let isDirectory = false;
	try {
		isDirectory = (await fs.promises.stat(cwd)).isDirectory();
	} catch {
		/* Report sanitized literal below. */
	}
	if (!isDirectory)
		throw new Error(
			`working_dir is not a directory: ${sanitizeTerminalLine(cwd)}`,
		);
	return {
		command,
		cwd,
		title: sanitizeTerminalLine(params.title).slice(0, 80) || "terminal",
	};
}

export default function (pi: ExtensionAPI) {
	let runtime: TerminalRuntime | undefined;
	let wiredManager: TerminalManager | undefined;
	let sessionGeneration = 0;
	let managerGeneration = -1;
	let shuttingDown = false;
	let currentContext: ExtensionContext | undefined;
	let sessionAbort: AbortController | undefined;
	let ui: ExtensionUIContext | undefined;
	let unsubStatus: (() => void) | undefined;
	let unsubActivation: (() => void) | undefined;
	const resultDelivery = createCompletionDelivery();
	const monitorRows = new Map<string, string>();
	const updateMonitorWidget = () => {
		if (currentContext?.mode !== "tui" || !ui) return;
		try {
			const rows = [...monitorRows.values()];
			ui.setWidget(
				"background-monitors",
				rows.length ? () => new Text(rows.join("\n"), 0, 0) : undefined,
			);
		} catch {
			/* UI may be unavailable during teardown. */
		}
	};

	const getRuntime = () => (runtime ??= createTerminalRuntime());

	/** Initialize and wire the current session's synchronous manager atomically. */
	const getManager = () => {
		if (shuttingDown)
			throw new Error("Background terminal session is shutting down.");
		const manager = getRuntime().manager;
		if (wiredManager !== manager || managerGeneration !== sessionGeneration) {
			unsubStatus?.();
			wiredManager?.view.setOnSettled(undefined);
			wiredManager?.view.setOnMonitorReport(undefined);
			wiredManager?.view.setOnMonitorExpired(undefined);
			wiredManager = manager;
			managerGeneration = sessionGeneration;
			manager.view.setOnSettled(onSettled);
			manager.view.setOnMonitorReport(onMonitorReport);
			manager.view.setOnMonitorExpired((id) => {
				resultDelivery.acknowledge(persistedDeliveryIds());
				if (resultDelivery.expireMonitor(id)) {
					try {
						ui?.notify(
							`Monitor ${sanitizeTerminalLine(id)} report expired; its expiry is included in the pending monitor summary.`,
							"info",
						);
					} catch {
						/* No UI during teardown. */
					}
					flushResults();
				}
			});
			unsubStatus = manager.view.subscribeLifecycle(() =>
				updateStatus(manager),
			);
			updateStatus(manager);
		}
		return manager;
	};

	/** One-line footer status, only while ≥1 terminal is running. Lifecycle
	 * notifications exclude output chunks, and runningCount never reads output. */
	let statusRunning = 0;
	const updateStatus = (manager: TerminalManager) => {
		if (!ui) return;
		try {
			const running = manager.view.runningCount();
			if (running === statusRunning) return;
			statusRunning = running;
			if (running === 0) {
				ui.setStatus(STATUS_KEY, undefined);
				return;
			}
			const line = ui.theme.fg(
				"accent",
				`■ ${running} background terminal${running === 1 ? "" : "s"} running · /ps`,
			);
			ui.setStatus(STATUS_KEY, line);
		} catch {
			// UI may be unavailable (print/RPC modes or teardown).
		}
	};

	const deliverResult = (result: CompletionResult) => {
		try {
			pi.sendMessage(
				{
					customType: result.details.kind
						? "background-monitor-report"
						: "background-terminal-result",
					content: result.content,
					display: !!result.details.kind,
					details: result.details,
				},
				// followUp: queued until the agent has no more tool calls — never
				// interrupts a mid-turn stream. triggerTurn: wakes the model
				// immediately iff idle; if busy, the queued follow-up is delivered
				// when the current run settles. Acceptance here is synchronous;
				// the host does not report later asynchronous failures to this caller.
				{ deliverAs: "followUp", triggerTurn: true },
			);
			return true;
		} catch (error) {
			// Session may be shutting down, but retain the bounded payload so any
			// later agent-settled flush can retry instead of silently dropping it.
			console.error("background-terminals: failed to deliver result", error);
			return false;
		}
	};

	// Decode host entries here; delivery policy only sees observed delivery ids.
	const deliveryIds = (
		entries: Iterable<{ type: string; customType?: string; details?: unknown }>,
	) => {
		const ids: string[] = [];
		for (const entry of entries) {
			if (
				entry.type !== "custom_message" ||
				(entry.customType !== "background-terminal-result" &&
					entry.customType !== "background-monitor-report")
			)
				continue;
			const id = record(entry.details).deliveryId;
			if (typeof id === "string") ids.push(id);
		}
		return ids;
	};
	const persistedDeliveryIds = (ctx = currentContext) =>
		ctx ? deliveryIds(ctx.sessionManager.getBranch()) : [];

	const flushResults = () => {
		for (const result of resultDelivery.idle({
			isIdle: currentContext?.isIdle() ?? true,
			persisted: persistedDeliveryIds(),
		})) {
			resultDelivery.sent(result, deliverResult(result));
		}
	};

	const onMonitorReport = (snap: TerminalSnapshot) => {
		monitorRows.set(
			snap.id,
			`${sanitizeTerminalLine(snap.id)} · ${sanitizeTerminalLine(snap.title)} · ${formatMonitorSummary(snap.monitor!)}`,
		);
		updateMonitorWidget();
		resultDelivery.defer(
			buildMonitorReport(snap, "monitor-progress", randomUUID()),
		);
		flushResults();
	};
	const onSettled = (snap: TerminalSnapshot, killPending: boolean) => {
		if (snap.monitor) {
			monitorRows.delete(snap.id);
			updateMonitorWidget();
			resultDelivery.defer(
				buildMonitorReport(snap, "monitor-final", randomUUID()),
			);
			if (!killPending) flushResults();
			return;
		}
		// Prebuild and retain only the bounded model payload. The manager supplies
		// bounded, spill-free output tails here rather than its multi-megabyte UI
		// snapshot, so a kill reservation or failed send cannot pin full output.
		resultDelivery.defer({
			id: snap.id,
			content: buildTerminalResultMessage(snap),
			details: {
				deliveryId: randomUUID(),
				id: sanitizeTerminalLine(snap.id),
				title: sanitizeTerminalLine(snap.title),
				status: snap.status,
				...(snap.exitCode === undefined ? {} : { exitCode: snap.exitCode }),
				...(snap.signal ? { signal: sanitizeTerminalLine(snap.signal) } : {}),
			},
		});
		// Active runs consume structural drafts at a boundary. Idle exits still
		// wake Pi; held kill results remain owned by the observing tool.
		if (!killPending) flushResults();
	};

	const openPs = async (ctx: ExtensionContext) => {
		const manager = getManager();
		if (ctx.mode !== "tui") {
			if (ctx.hasUI) {
				const terminals = manager.view.list();
				ctx.ui.notify(
					terminals.length === 0
						? "No background terminals."
						: terminals.map((snap) => describeTerminal(snap)).join("\n"),
					"info",
				);
			}
			return;
		}
		if (manager.view.size() === 0) {
			ctx.ui.notify(
				"No background terminals yet. The agent starts them with bg_start.",
				"info",
			);
			return;
		}
		await openTerminalInspector(ctx, manager.view, sessionAbort?.signal);
	};

	pi.on("session_start", (_event, ctx) => {
		shuttingDown = false;
		currentContext = ctx;
		resultDelivery.startSession();
		sessionGeneration++;
		const statusOptions: UIStatusOptionsEvent = {
			key: STATUS_KEY,
			preserveSelectedColors: true,
		};
		pi.events.emit(UI_CUSTOMIZATION_STATUS_OPTIONS_EVENT, statusOptions);
		sessionAbort?.abort();
		sessionAbort = new AbortController();
		if (ctx.hasUI) ui = ctx.ui;
		unsubActivation?.();
		unsubActivation = pi.events.on(
			UI_CUSTOMIZATION_STATUS_ACTIVATION_EVENT,
			(data) => {
				const activation = data as Partial<UIStatusActivationEvent>;
				if (
					activation.key !== STATUS_KEY ||
					activation.sessionId !== ctx.sessionManager.getSessionId()
				)
					return;
				void openPs(ctx).catch((error) =>
					ctx.ui.notify(
						error instanceof Error ? error.message : String(error),
						"error",
					),
				);
			},
		);
	});

	const proposeResults = (
		event: TurnEndEvent | AgentBeforeSettleEvent,
		ctx: ExtensionContext,
	) => {
		currentContext = ctx;
		// canContinue describes the pre-draft projection. Pi validates the
		// resulting projection after all handlers have proposed their entries.
		const results = resultDelivery.propose({
			outcome: event.outcome,
			persisted: persistedDeliveryIds(ctx),
			proposed: deliveryIds(event.entries),
		});
		if (!results.length) return;
		return {
			entries: [
				...event.entries,
				...results.map((result) => ({
					type: "custom_message" as const,
					customType: result.details.kind
						? "background-monitor-report"
						: "background-terminal-result",
					content: result.content,
					display: !!result.details.kind,
					details: result.details,
				})),
			],
			continue: true,
		};
	};
	pi.on("turn_end", proposeResults);
	pi.on("agent_before_settle", proposeResults);
	pi.on("agent_start", (_event, ctx) => {
		currentContext = ctx;
		resultDelivery.startRun();
	});
	pi.on("turn_start", (_event, ctx) =>
		resultDelivery.acknowledge(persistedDeliveryIds(ctx)),
	);
	pi.on("agent_settled", (_event, ctx) => {
		currentContext = ctx;
		flushResults();
	});

	// /new, /resume, /fork, /reload, and quit all emit session_shutdown for
	// the old extension instance. Processes never survive a session
	// transition: disposing the runtime runs the manager finalizer →
	// disposeAll → every entry scope → SIGTERM→SIGKILL tree kill, each close
	// bounded so a wedged process cannot hang shutdown.
	pi.on("session_shutdown", async () => {
		monitorRows.clear();
		updateMonitorWidget();
		shuttingDown = true;
		currentContext = undefined;
		sessionGeneration++;
		sessionAbort?.abort();
		sessionAbort = undefined;
		resultDelivery.shutdown();
		unsubStatus?.();
		unsubStatus = undefined;
		unsubActivation?.();
		unsubActivation = undefined;
		try {
			ui?.setStatus(STATUS_KEY, undefined);
		} catch {
			// UI may already be gone.
		}
		statusRunning = 0;
		ui = undefined;
		const closing = runtime;
		runtime = undefined;
		wiredManager?.view.setOnSettled(undefined);
		wiredManager?.view.setOnMonitorReport(undefined);
		wiredManager?.view.setOnMonitorExpired(undefined);
		wiredManager = undefined;
		managerGeneration = -1;
		await closing?.dispose();
	});

	// --- Tools -------------------------------------------------------------

	pi.registerTool({
		name: "bg_start",
		label: "Start Background Terminal",
		description: BG_START_TOOL_DESCRIPTION,
		promptSnippet: BG_START_PROMPT_SNIPPET,
		promptGuidelines: BG_START_PROMPT_GUIDELINES,
		parameters: BgStartParams,
		prepareArguments: prepareBgStartArguments,
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		renderCall(args, theme) {
			const title = stringValue(args.title) || "terminal";
			return renderCompactMetadata(theme, "bg_start", title);
		},
		renderResult: renderStartResult,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const manager = getManager();

			const { command, cwd, title } = await prepareStart(params, ctx);
			const snap = await runTool(manager.start({ command, title, cwd }));

			return {
				content: [{ type: "text", text: buildStartResult(snap) }],
				details: {
					id: sanitizeTerminalLine(snap.id),
					title: sanitizeTerminalLine(snap.title),
					cwd: sanitizeTerminalLine(cwd),
					pid: snap.pid,
				},
			};
		},
	});

	pi.registerTool({
		name: "monitor",
		label: "Start Background Monitor",
		description: MONITOR_TOOL_DESCRIPTION,
		promptSnippet: MONITOR_PROMPT_SNIPPET,
		promptGuidelines: MONITOR_PROMPT_GUIDELINES,
		parameters: MonitorParams,
		prepareArguments: prepareMonitorArguments,
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		renderCall: (args, theme) =>
			renderCompactMetadata(theme, "monitor", stringValue(args.title)),
		renderResult: renderStartResult,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const config: MonitorConfig = {
				intervalSeconds: params.interval_seconds ?? 30,
				timeoutSeconds: params.timeout_seconds ?? 1800,
				errorPolicy: params.error_policy ?? "fail-fast",
				itemTimeoutEnabled: params.item_timeout_enabled ?? false,
				itemTimeoutSeconds: params.item_timeout_seconds ?? 120,
			};
			validateMonitorConfig(config);
			const options = await prepareStart(params, ctx);
			const snap = await runTool(
				getManager().start({ ...options, monitor: config }),
			);
			return {
				content: [{ type: "text", text: buildMonitorStartResult(snap) }],
				details: {
					id: snap.id,
					title: snap.title,
					cwd: sanitizeTerminalLine(snap.cwd),
					pid: snap.pid,
					monitor: snap.monitor,
				},
			};
		},
	});

	pi.registerTool({
		name: "bg_status",
		label: "Check Background Terminal",
		description: BG_STATUS_TOOL_DESCRIPTION,
		parameters: Type.Object(
			{
				id: Type.String({
					description: BG_STATUS_PARAMETER_DESCRIPTIONS.id,
					minLength: 1,
				}),
			},
			{ additionalProperties: false },
		),
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		renderCall: (args, theme) =>
			renderCompactMetadata(theme, "bg_status", stringValue(args.id)),
		renderResult: renderStatusResult,
		async execute(_toolCallId, params) {
			const manager = getManager();
			const snap = await manager.status(params.id);

			// This status is returning the settlement itself; a pending automatic
			// follow-up for the same settle would be a duplicate.
			resultDelivery.observe(snap);

			return {
				content: [{ type: "text", text: buildStatusResult(snap) }],
				details: {
					id: sanitizeTerminalLine(snap.id),
					status: snap.status,
					pid: snap.pid,
					exitCode: snap.exitCode,
					signal: snap.signal ? sanitizeTerminalLine(snap.signal) : undefined,
					...(snap.monitor ? { monitor: snap.monitor } : {}),
				},
			};
		},
	});

	pi.registerTool({
		name: "bg_list",
		label: "List Background Terminals",
		description: BG_LIST_TOOL_DESCRIPTION,
		parameters: Type.Object({}, { additionalProperties: false }),
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		renderCall: (_args, theme) => renderCompactMetadata(theme, "bg_list"),
		renderResult: renderListResult,
		async execute() {
			const manager = getManager();
			const terminals = manager.view.list();
			const text =
				terminals.length === 0
					? "No background terminals."
					: terminals.map((snap) => describeTerminal(snap)).join("\n");
			return {
				content: [{ type: "text", text }],
				details: {
					terminals: terminals.map((snap) => ({
						id: sanitizeTerminalLine(snap.id),
						title: sanitizeTerminalLine(snap.title),
						status: snap.status,
						pid: snap.pid,
						...(snap.monitor ? { monitor: snap.monitor } : {}),
					})),
				},
			};
		},
	});

	pi.registerTool({
		name: "bg_kill",
		label: "Kill Background Terminals",
		description: BG_KILL_TOOL_DESCRIPTION,
		parameters: Type.Object(
			{
				ids: Type.Array(Type.String({ minLength: 1 }), {
					description: BG_KILL_PARAMETER_DESCRIPTIONS.ids,
					minItems: 1,
				}),
			},
			{ additionalProperties: false },
		),
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		renderCall(args, theme) {
			const ids = Array.isArray(args.ids)
				? args.ids.map(stringValue).filter(Boolean).join(", ")
				: "";
			return renderCompactMetadata(theme, "bg_kill", ids);
		},
		renderResult: renderKillResult,
		async execute(_toolCallId, params, signal) {
			const manager = getManager();
			const ids = [...new Set(params.ids)];

			const releaseDelivery = resultDelivery.reserve(ids);
			const operation = manager.kill(ids);
			let report: Awaited<typeof operation>;
			try {
				report = await runTool(operation, {
					signal,
					interruptMessage:
						"Kill wait aborted; termination continues in the background.",
				});
			} catch (error) {
				// The manager operation is intentionally uncancelled. Release the hold
				// without consuming anything, then flush when termination finishes; this
				// also covers agent_settled racing ahead of process termination.
				releaseDelivery(false);
				void operation.then(flushResults, flushResults);
				throw error;
			}

			// Only a successfully returning tool consumes automatic delivery.
			releaseDelivery(
				report.map((entry) => ({
					id: entry.id,
					revision: entry.monitor?.revision,
				})),
			);

			return {
				content: [{ type: "text", text: buildKillReport(report) }],
				details: {
					results: report.map((entry) => ({
						id: sanitizeTerminalLine(entry.id),
						title: sanitizeTerminalLine(entry.title),
						status: entry.status,
						killed: entry.killed,
						...(entry.monitor ? { monitor: entry.monitor } : {}),
					})),
				},
			};
		},
	});

	// --- Result message rendering ------------------------------------------

	pi.registerMessageRenderer(
		"background-monitor-report",
		renderMonitorReportMessage,
	);
	pi.registerMessageRenderer(
		"background-terminal-result",
		renderTerminalResultMessage,
	);

	// --- Command ------------------------------------------------------------

	pi.registerCommand("ps", {
		description: "List and inspect background terminals",
		handler: async (_args, ctx) => openPs(ctx),
	});
}
