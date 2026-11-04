import { formatElapsed, type TerminalSnapshot } from "./domain.ts";
import type { MonitorSnapshot } from "./monitor-types.ts";
import type { CompletionResult } from "./result-delivery.ts";
import { sanitizeTerminalLine } from "./terminal-text.ts";
export const MONITOR_TOOL_DESCRIPTION =
	"Launch an instrumented shell command as a background monitor and return immediately. Reports progress visibly and to the agent every interval_seconds (default 30); final settlement reports immediately. Overall timeout_seconds defaults to 1800 and is extension-enforced. Shares bg_start limits, no stdin, session scope, /ps, bg_status/bg_list/bg_kill. " +
	'Command stdout must emit lines prefixed exactly @@monitor followed by a space and JSON: {"type":"progress","completed":30,"total":100,"message":"optional"} or {"type":"failure","item":"31","message":"optional","reason":"timeout"}. completed counts processed items including failures; failures do not increment it. total is optional then fixed, counts cannot go backward; process exit determines completion. Malformed/oversized events fail the monitor. ' +
	"error_policy defaults to fail-fast (terminate on first failure), or continue-on-error (producer must continue itself; final result still failed). item_timeout_enabled defaults false; item_timeout_seconds defaults 120 and never enables timeouts alone. Per-item deadlines/cancellation MUST be implemented by the command using PI_MONITOR_ERROR_POLICY, PI_MONITOR_ITEM_TIMEOUT_ENABLED and PI_MONITOR_ITEM_TIMEOUT_SECONDS. In continue-on-error cancel a timed-out operation before proceeding and report its item with reason timeout. These arguments cannot enforce deadlines inside arbitrary commands. " +
	"Protocol bounds: 16 KiB/line, item 256 UTF-8 bytes, message 1024 bytes, safe nonnegative integer counts. Distinct failures: 10000 max, 10 MiB log max, preview 10; inability to preserve further failures stops the task. Logs expire five minutes after settlement. Reports may coalesce while agent delivery waits for a safe boundary. Any failure, timeout, or incomplete reported total makes final status unsuccessful even at exit 0.";
export const MONITOR_PROMPT_SNIPPET =
	"Run an instrumented batch command with periodic progress and failed-item accounting";
export const MONITOR_PROMPT_GUIDELINES = [
	"Use monitor for finite commands instrumented with @@monitor JSON events; use bg_start for arbitrary servers/watchers.",
	"After starting a monitor, continue useful work; reports arrive automatically without polling.",
	"Per-item timeouts require cooperative cancellation in the command; setting tool arguments alone does not enforce them.",
];
export function boundedMonitorText(text: string, maxBytes: number): string {
	const clean = sanitizeTerminalLine(text);
	if (Buffer.byteLength(clean) <= maxBytes) return clean;
	let result = "",
		bytes = 0;
	for (const char of clean) {
		const size = Buffer.byteLength(char);
		if (bytes + size > maxBytes - 3) break;
		result += char;
		bytes += size;
	}
	return result + "…";
}
export function formatMonitorSummary(m: MonitorSnapshot): string {
	const progress =
		m.completed === undefined
			? "progress not reported"
			: `${m.completed}/${m.total ?? "?"} processed`;
	const failures = m.failures.accountingComplete
		? `${m.failures.count} failed`
		: `${m.failures.count} recorded failures (accounting incomplete)`;
	return `${progress} · ${failures}${m.reason ? ` · ${m.reason}` : ""}`;
}
export function formatMonitorConfiguration(m: MonitorSnapshot): string {
	const c = m.config;
	return `reports ${c.intervalSeconds}s · overall timeout ${c.timeoutSeconds}s · ${c.errorPolicy} · item timeout ${c.itemTimeoutEnabled ? `${c.itemTimeoutSeconds}s` : `disabled (${c.itemTimeoutSeconds}s when enabled)`}`;
}
export function formatMonitorFailures(m: MonitorSnapshot): string {
	const pointer = m.failures.logPath
		? `Failure log (five-minute retention): ${sanitizeTerminalLine(m.failures.logPath)}\n`
		: "";
	return (
		pointer +
		m.failures.preview
			.map(
				(f) =>
					`Failed item ${sanitizeTerminalLine(f.item)}${f.reason ? ` (${f.reason})` : ""}${f.message ? `: ${boundedMonitorText(f.message, 80)}` : ""}`,
			)
			.join("\n")
	);
}
export function buildMonitorStartResult(snap: TerminalSnapshot): string {
	const m = snap.monitor!;
	return `Started monitor ${sanitizeTerminalLine(snap.id)} "${sanitizeTerminalLine(snap.title)}" (pid ${snap.pid ?? "?"}).\n${formatMonitorConfiguration(m)}\nReports arrive automatically; /ps or bg_status for inspection, bg_kill to stop. Per-item deadlines require the command to enforce cancellation.`;
}
export function buildMonitorReport(
	snap: TerminalSnapshot,
	kind: "monitor-progress" | "monitor-final",
	deliveryId: string,
): CompletionResult {
	const m = snap.monitor!;
	const lines = [
		`Monitor ${sanitizeTerminalLine(snap.id)} "${boundedMonitorText(snap.title, 100)}" ${kind === "monitor-final" ? snap.status : "progress"} after ${formatElapsed(snap)}.`,
		formatMonitorSummary(m),
	];
	if (kind === "monitor-final")
		lines.push(
			`Exit: ${sanitizeTerminalLine(snap.signal ?? String(snap.exitCode ?? "unknown"))}`,
		);
	if (m.message) lines.push(boundedMonitorText(m.message, 256));
	if (snap.errorText)
		lines.push(`Error: ${boundedMonitorText(snap.errorText, 256)}`);
	lines.push(formatMonitorFailures(m));
	// Keep newlines for model readability, but bound the complete payload by codepoint.
	let content = lines.filter(Boolean).join("\n");
	if (Buffer.byteLength(content) > 4096) {
		let result = "",
			bytes = 0;
		for (const char of content) {
			const size = Buffer.byteLength(char);
			if (bytes + size > 4093) break;
			result += char;
			bytes += size;
		}
		content = result + "…";
	}
	return {
		id: snap.id,
		content,
		details: {
			deliveryId,
			id: sanitizeTerminalLine(snap.id),
			title: boundedMonitorText(snap.title, 100),
			status: snap.status,
			...(snap.exitCode === undefined ? {} : { exitCode: snap.exitCode }),
			...(snap.signal ? { signal: sanitizeTerminalLine(snap.signal) } : {}),
			kind,
			revision: m.revision,
			monitor: structuredClone(m),
			createdAt: snap.createdAt,
			...(snap.settledAt === undefined ? {} : { settledAt: snap.settledAt }),
		},
	};
}
