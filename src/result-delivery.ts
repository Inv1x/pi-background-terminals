import type { TerminalSnapshot } from "./domain.ts";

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

	const eligible = () =>
		[...pending.values()].filter(
			(result) => !holds.has(result.id) && !sending.has(result),
		);
	const consume = (ids: Iterable<string>) => {
		for (const id of ids) pending.delete(id);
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
		},
		startRun() {
			allowIdleWakeup = true;
		},
		defer(result: CompletionResult) {
			if (!stopped) pending.set(result.id, result);
		},
		/** Successful status/kill observation consumes automatic delivery. */
		observe(snapshot: Pick<TerminalSnapshot, "id" | "status">) {
			if (snapshot.status !== "running") consume([snapshot.id]);
		},
		/** Reserve results while a tool may return them; release is idempotent. */
		reserve(ids: Iterable<string>) {
			const unique = [...new Set(ids)];
			for (const id of unique) holds.set(id, (holds.get(id) ?? 0) + 1);
			let released = false;
			return (observed: boolean) => {
				if (released) return;
				released = true;
				for (const id of unique) {
					const count = (holds.get(id) ?? 1) - 1;
					if (count <= 0) holds.delete(id);
					else holds.set(id, count);
				}
				if (observed) consume(unique);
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
