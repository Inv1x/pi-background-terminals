import type { MonitorEvent } from "./monitor-types.ts";
export const MONITOR_PREFIX = "@@monitor ";
export const MAX_MONITOR_LINE_BYTES = 16 * 1024;
export const MAX_MONITOR_ITEM_BYTES = 256;
export const MAX_MONITOR_MESSAGE_BYTES = 1024;

function validEvent(value: unknown): value is MonitorEvent {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const e = value as Record<string, unknown>;
	const integer = (v: unknown) =>
		typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
	const text = (v: unknown, limit: number) =>
		typeof v === "string" && Buffer.byteLength(v) <= limit;
	if (e.message !== undefined && !text(e.message, MAX_MONITOR_MESSAGE_BYTES))
		return false;
	if (e.type === "progress")
		return (
			Object.keys(e).every((k) =>
				["type", "completed", "total", "message"].includes(k),
			) &&
			integer(e.completed) &&
			(e.total === undefined ||
				(integer(e.total) && (e.total as number) >= (e.completed as number)))
		);
	if (e.type === "failure")
		return (
			Object.keys(e).every((k) =>
				["type", "item", "message", "reason"].includes(k),
			) &&
			text(e.item, MAX_MONITOR_ITEM_BYTES) &&
			(e.item as string).length > 0 &&
			(e.reason === undefined || e.reason === "timeout")
		);
	return false;
}

/** Scan once, retaining only bounded protocol lines; ordinary logs remain in capture. */
export function createMonitorParser(handlers: {
	onEvent(event: MonitorEvent): void;
	onError(message: string): void;
}) {
	let buffer = "",
		bytes = 0,
		ignored = false,
		stopped = false;
	const fail = (message: string) => {
		if (stopped) return;
		stopped = true;
		buffer = "";
		handlers.onError(message);
	};
	const line = () => {
		if (!ignored && buffer.startsWith(MONITOR_PREFIX)) {
			let event: unknown;
			try {
				event = JSON.parse(
					buffer.slice(MONITOR_PREFIX.length).replace(/\r$/, ""),
				);
			} catch {
				fail("Invalid monitor event JSON");
				return;
			}
			if (!validEvent(event)) {
				fail("Invalid monitor event schema or field bounds");
				return;
			}
			handlers.onEvent(event);
		}
		buffer = "";
		bytes = 0;
		ignored = false;
	};
	return {
		push(chunk: string) {
			if (stopped) return;
			// Segments avoid character-by-character scans of large ordinary log lines.
			let start = 0;
			while (start < chunk.length && !stopped) {
				const newline = chunk.indexOf("\n", start);
				const end = newline < 0 ? chunk.length : newline;
				if (!ignored) {
					const piece = chunk.slice(start, end);
					const needed = Math.max(0, MONITOR_PREFIX.length - buffer.length);
					const prefix = buffer + piece.slice(0, needed);
					if (
						!MONITOR_PREFIX.startsWith(prefix) &&
						!prefix.startsWith(MONITOR_PREFIX)
					) {
						ignored = true;
						buffer = "";
					} else {
						bytes += Buffer.byteLength(piece);
						if (bytes > MAX_MONITOR_LINE_BYTES) {
							fail("Monitor event line exceeds byte limit");
							return;
						}
						buffer += piece;
					}
				}
				if (newline < 0) break;
				line();
				start = newline + 1;
			}
		},
		finish() {
			if (stopped) return;
			line();
			stopped = true;
			buffer = "";
		},
	};
}
