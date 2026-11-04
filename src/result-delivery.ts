import type { TerminalSnapshot } from "./domain.ts";
import type { MonitorSnapshot } from "./monitor-types.ts";

/** Only the prebuilt, bounded model payload is retained, never a UI snapshot. */
export interface CompletionResult {
	readonly id: string;
	readonly content: string;
	readonly details: {
		/** Terminal ids restart on reload; delivery ids never do. */
		readonly deliveryId: string;
		readonly id: string;
		readonly title: string;
		readonly status: TerminalSnapshot["status"];
		readonly exitCode?: number;
		readonly signal?: string;
		readonly kind?: "monitor-progress" | "monitor-final" | "monitor-expiry";
		readonly revision?: number;
		readonly monitor?: MonitorSnapshot;
		readonly createdAt?: number;
		readonly settledAt?: number;
	};
}

/**
 * Completion delivery policy, without host effects. Drafts are proposals, not
 * acknowledgements. The host supplies branch/draft delivery ids, executes idle
 * sends synchronously, and reports each outcome with sent() using the returned
 * result object. Success means synchronous host acceptance, not later persistence;
 * asynchronous send failures are not observable through the host's send interface.
 */
export function createCompletionDelivery() {
	const pending = new Map<string, CompletionResult>();
	const holds = new Map<string, number>();
	const sending = new Set<CompletionResult>();
	let stopped = false;
	let allowIdleWakeup = true;
	let expiredCount = 0;
	let expiredUnsuccessful = 0;

	const eligible = () =>
		[...pending.values()].filter(
			(result) => !holds.has(result.id) && !sending.has(result),
		);
	const observeRevision = (id: string, revision?: number) => {
		const current = pending.get(id);
		if (current?.details.kind) {
			if (revision !== undefined && current.details.revision === revision)
				pending.delete(id);
		} else if (current) pending.delete(id);
	};
	const acknowledge = (deliveryIds: Iterable<string>) => {
		const committed = new Set(deliveryIds);
		for (const result of eligible()) {
			if (committed.has(result.details.deliveryId)) pending.delete(result.id);
		}
	};

	return {
		startSession() {
			stopped = false;
			allowIdleWakeup = true;
			expiredCount = 0;
			expiredUnsuccessful = 0;
		},
		/** Manager retention owns monitor report lifetime as well as its logs. */
		expireMonitor(id: string) {
			const result = pending.get(id);
			if (
				stopped ||
				!result ||
				!["monitor-progress", "monitor-final"].includes(
					result.details.kind ?? "",
				)
			)
				return false;
			pending.delete(id);
			sending.delete(result);
			expiredCount = Math.min(Number.MAX_SAFE_INTEGER, expiredCount + 1);
			if (result.details.status !== "done")
				expiredUnsuccessful = Math.min(
					Number.MAX_SAFE_INTEGER,
					expiredUnsuccessful + 1,
				);
			const summaryId = "monitor-expiry-summary";
			pending.set(summaryId, {
				id: summaryId,
				content: `Since session start, ${expiredCount} unacknowledged monitor reports expired at the five-minute terminal retention limit (${expiredUnsuccessful} unsuccessful). Per-item details and failure logs for these expired monitors are no longer retained. This summary replaces expired reports to keep pending delivery bounded.`,
				details: {
					deliveryId: `${result.details.deliveryId}:expiry:${expiredCount}`,
					id: summaryId,
					title: "Expired monitor reports",
					kind: "monitor-expiry",
					revision: expiredCount,
					status: expiredUnsuccessful ? "failed" : "done",
				},
			});
			return true;
		},
		startRun() {
			allowIdleWakeup = true;
		},
		defer(result: CompletionResult) {
			if (stopped) return;
			const current = pending.get(result.id);
			if (
				current?.details.kind &&
				result.details.kind &&
				(current.details.kind === "monitor-final" ||
					(result.details.revision ?? 0) <= (current.details.revision ?? 0))
			)
				return;
			pending.set(result.id, result);
		},
		/** Observe exactly the monitor revision returned, never a newer report. */
		observe(
			snapshot: Pick<TerminalSnapshot, "id" | "status"> & {
				monitor?: Pick<MonitorSnapshot, "revision">;
			},
		) {
			if (snapshot.monitor)
				observeRevision(snapshot.id, snapshot.monitor.revision);
			else if (snapshot.status !== "running") observeRevision(snapshot.id);
		},
		/** Reserve results while a tool may return them; release is idempotent. */
		reserve(ids: Iterable<string>) {
			const unique = [...new Set(ids)];
			for (const id of unique) holds.set(id, (holds.get(id) ?? 0) + 1);
			let released = false;
			return (
				observed: boolean | readonly { id: string; revision?: number }[],
			) => {
				if (released) return;
				released = true;
				for (const id of unique) {
					const count = (holds.get(id) ?? 1) - 1;
					if (count <= 0) holds.delete(id);
					else holds.set(id, count);
				}
				if (observed === true) {
					for (const id of unique) observeRevision(id);
				} else if (observed !== false) {
					for (const item of observed)
						if (unique.includes(item.id))
							observeRevision(item.id, item.revision);
				}
			};
		},
		acknowledge,
		propose(facts: {
			outcome: string;
			persisted: Iterable<string>;
			proposed: Iterable<string>;
		}) {
			if (stopped) return [];
			acknowledge(facts.persisted);
			if (facts.outcome !== "completed") {
				allowIdleWakeup = false;
				return [];
			}
			const proposed = new Set(facts.proposed);
			return eligible().filter(
				(result) => !proposed.has(result.details.deliveryId),
			);
		},
		/** Returned results are reserved until the host reports their send outcome. */
		idle(facts: { isIdle: boolean; persisted: Iterable<string> }) {
			if (stopped || !allowIdleWakeup || !facts.isIdle) return [];
			acknowledge(facts.persisted);
			const results = eligible();
			for (const result of results) sending.add(result);
			return results;
		},
		sent(result: CompletionResult, success: boolean) {
			if (!sending.delete(result)) return;
			if (success && pending.get(result.id) === result)
				pending.delete(result.id);
			// Failure leaves the bounded payload eligible for a later retry.
		},
		shutdown() {
			stopped = true;
			pending.clear();
			holds.clear();
			sending.clear();
		},
	};
}
