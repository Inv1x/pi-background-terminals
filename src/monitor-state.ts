import type { FailureLedger } from "./monitor-failures.ts";
import type {
	MonitorConfig,
	MonitorEvent,
	MonitorReason,
	MonitorSnapshot,
} from "./monitor-types.ts";
export function validateMonitorConfig(config: MonitorConfig): void {
	for (const seconds of [
		config.intervalSeconds,
		config.timeoutSeconds,
		config.itemTimeoutSeconds,
	]) {
		if (
			typeof seconds !== "number" ||
			!Number.isFinite(seconds) ||
			seconds < 1 ||
			!Number.isSafeInteger(Math.round(seconds * 1000))
		)
			throw new Error(
				"Monitor durations must be finite seconds >= 1 with safe millisecond conversion",
			);
	}
	if (
		!["fail-fast", "continue-on-error"].includes(config.errorPolicy) ||
		typeof config.itemTimeoutEnabled !== "boolean"
	)
		throw new Error("Invalid monitor error policy or item timeout setting");
}
export function createMonitorState(
	configuration: MonitorConfig,
	failures: FailureLedger,
) {
	const config = { ...configuration };
	let completed: number | undefined,
		total: number | undefined,
		message: string | undefined,
		reason: MonitorReason | undefined,
		revision = 0;
	let final:
		| { status: "done" | "failed" | "killed"; monitor: MonitorSnapshot }
		| undefined;
	const snapshot = (): MonitorSnapshot => ({
		config: { ...config },
		revision,
		...(completed === undefined ? {} : { completed }),
		...(total === undefined ? {} : { total }),
		...(message === undefined ? {} : { message }),
		failures: failures.snapshot(),
		...(reason ? { reason } : {}),
	});
	const stop = (why: MonitorReason, error?: string) => {
		reason ??= why;
		revision++;
		return { stop: reason, error };
	};
	return {
		accept(event: MonitorEvent): { stop?: MonitorReason; error?: string } {
			if (final) return {};
			if (event.type === "failure") {
				const added = failures.add(event);
				if (added.error) return stop("failure-accounting", added.error);
				if (added.added) revision++;
				if (config.errorPolicy === "fail-fast") return stop("item-failure");
			} else {
				if (
					(completed !== undefined && event.completed < completed) ||
					(total !== undefined &&
						((event.total !== undefined && total !== event.total) ||
							event.completed > total))
				)
					return stop(
						"protocol-error",
						"Monitor progress moved backward or changed/exceeded its known total",
					);
				completed = event.completed;
				total = event.total ?? total;
				message = event.message ?? message;
				revision++;
			}
			return {};
		},
		snapshot,
		stop(why: MonitorReason) {
			if (!final && !reason) {
				reason = why;
				revision++;
			}
		},
		tick() {
			if (!final) revision++;
			return snapshot();
		},
		finalize(input: {
			exitCode?: number;
			processErrored: boolean;
			stopReason?: MonitorReason;
		}) {
			if (final) return final;
			reason ??=
				input.stopReason ??
				(input.processErrored || input.exitCode !== 0
					? "process-error"
					: failures.snapshot().count > 0
						? "item-failure"
						: total !== undefined && completed !== total
							? "incomplete-progress"
							: "exit");
			revision++;
			final = {
				status:
					reason === "cancelled"
						? "killed"
						: reason === "exit"
							? "done"
							: "failed",
				monitor: snapshot(),
			};
			return final;
		},
	};
}
