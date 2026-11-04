import assert from "node:assert/strict";
import test from "node:test";
import {
	type CompletionResult,
	createCompletionDelivery,
} from "../src/result-delivery.ts";

function result(id: string, deliveryId = `delivery-${id}`): CompletionResult {
	return {
		id,
		content: "bounded model output",
		details: { id, deliveryId, title: id, status: "done" },
	};
}

const completed = {
	outcome: "completed",
	persisted: [],
	proposed: [],
};
const idle = { isIdle: true, persisted: [] };

function monitorResult(revision: number, final = false): CompletionResult {
	const base = result("monitor", `monitor-${revision}`);
	return {
		...base,
		details: {
			...base.details,
			kind: final ? "monitor-final" : "monitor-progress",
			revision,
			status: final ? "done" : "running",
		},
	};
}
test("newest progress coalesces and old observations cannot consume final", () => {
	const d = createCompletionDelivery();
	for (let n = 1; n <= 1000; n++) d.defer(monitorResult(n));
	assert.deepEqual(
		d.propose(completed).map((r) => r.details.revision),
		[1000],
	);
	const final = monitorResult(1001, true);
	d.defer(final);
	d.defer(monitorResult(999));
	d.acknowledge(["monitor-1000"]);
	d.observe({ id: "monitor", status: "running", monitor: { revision: 1000 } });
	assert.deepEqual(d.propose(completed), [final]);
	d.observe({ id: "monitor", status: "done", monitor: { revision: 1001 } });
	assert.deepEqual(d.propose(completed), []);
});
test("current running observation consumes only its revision and stale sends preserve replacements", () => {
	const d = createCompletionDelivery(),
		p = monitorResult(1);
	d.defer(p);
	assert.deepEqual(d.idle(idle), [p]);
	const next = monitorResult(2);
	d.defer(next);
	d.sent(p, true);
	assert.deepEqual(d.propose(completed), [next]);
	d.observe({ id: "monitor", status: "running", monitor: { revision: 2 } });
	assert.deepEqual(d.propose(completed), []);
});
test("exact reservation observation never consumes a newer monitor revision", () => {
	const d = createCompletionDelivery(),
		release = d.reserve(["monitor"]);
	d.defer(monitorResult(3, true));
	release([{ id: "monitor", revision: 1 }]);
	assert.equal(d.propose(completed).length, 1);
	d.propose({ ...completed, outcome: "aborted" });
	assert.deepEqual(d.idle(idle), []);
	d.startRun();
	assert.equal(d.propose(completed).length, 1);
});

test("expired monitor finals are bounded across retention cycles and summarized visibly", () => {
	const d = createCompletionDelivery();
	d.propose({ ...completed, outcome: "aborted" });
	for (let cycle = 0; cycle < 100; cycle++) {
		const id = `expired-${cycle}`,
			r = monitorResult(cycle + 1, true);
		d.defer({
			...r,
			id,
			details: { ...r.details, id, status: cycle % 2 ? "failed" : "done" },
		});
		assert.equal(d.expireMonitor(id), true);
	}
	assert.deepEqual(d.idle(idle), []);
	d.startRun();
	const pending = d.propose(completed);
	assert.equal(pending.length, 1);
	assert.equal(pending[0].details.kind, "monitor-expiry");
	assert.match(pending[0].content, /100/);
	assert.match(pending[0].content, /50 unsuccessful/);
	assert.doesNotMatch(pending[0].content, /failures\.jsonl/);
	const ordinary = result("ordinary");
	d.defer(ordinary);
	assert.equal(d.expireMonitor(ordinary.id), false);
	assert.equal(d.propose(completed).length, 2);
	d.acknowledge([pending[0].details.deliveryId]);
	assert.deepEqual(d.propose(completed), [ordinary]);
});

test("draft deduplication never acknowledges rejected or replaced proposals", () => {
	const delivery = createCompletionDelivery();
	const first = result("bt-1");
	delivery.defer(first);
	assert.deepEqual(delivery.idle({ ...idle, isIdle: false }), []);
	assert.deepEqual(delivery.propose(completed), [first]);
	assert.deepEqual(
		delivery.propose({ ...completed, proposed: [first.details.deliveryId] }),
		[],
	);
	// The host rejected/replaced the draft; no persisted acknowledgement exists.
	assert.deepEqual(delivery.propose(completed), [first]);
	delivery.acknowledge(["previous-runtime-delivery-id"]);
	assert.deepEqual(delivery.propose(completed), [first]);
	assert.deepEqual(
		delivery.propose({ ...completed, persisted: [first.details.deliveryId] }),
		[],
	);
	assert.deepEqual(delivery.idle(idle), []);
});

test("idle delivery acknowledges persisted drafts and retries failed sends once eligible", () => {
	const delivery = createCompletionDelivery();
	const committed = result("bt-1");
	const failed = result("bt-2");
	const successful = result("bt-3");
	for (const item of [committed, failed, successful]) delivery.defer(item);
	assert.deepEqual(
		delivery.idle({ ...idle, persisted: [committed.details.deliveryId] }),
		[failed, successful],
	);
	assert.deepEqual(delivery.idle(idle), [], "sends are already in flight");
	assert.deepEqual(
		delivery.propose(completed),
		[],
		"in-flight sends cannot be proposed again",
	);
	delivery.sent(failed, false);
	delivery.sent(successful, true);
	assert.deepEqual(delivery.idle({ ...idle, isIdle: false }), []);
	assert.deepEqual(delivery.propose(completed), [failed]);
	assert.deepEqual(delivery.idle(idle), [failed]);
	delivery.sent(failed, true);
	assert.deepEqual(delivery.propose(completed), []);
	assert.deepEqual(delivery.idle(idle), []);
});

test("kill reservations isolate held results from proposals and idle sends until observation", () => {
	const delivery = createCompletionDelivery();
	const held = result("bt-1");
	const unrelated = result("bt-2");
	const release = delivery.reserve([held.id, held.id]);
	const releaseOverlap = delivery.reserve([held.id]);
	delivery.defer(held);
	delivery.defer(unrelated);
	assert.deepEqual(delivery.propose(completed), [unrelated]);
	assert.deepEqual(delivery.idle(idle), [unrelated]);
	delivery.sent(unrelated, true);
	release(false); // aborted wait is not successful observation
	release(true); // release is idempotent, even if the outcome differs
	assert.deepEqual(delivery.propose(completed), []);
	releaseOverlap(false);
	assert.deepEqual(delivery.propose(completed), [held]);
	const successfulKill = delivery.reserve([held.id]);
	successfulKill(true);
	assert.deepEqual(delivery.idle(idle), []);
});

for (const outcome of ["aborted", "error"]) {
	test(`${outcome} boundaries suppress idle wakes without discarding unobserved results`, () => {
		const delivery = createCompletionDelivery();
		const held = result("bt-1");
		const release = delivery.reserve([held.id]);
		delivery.defer(held);
		assert.deepEqual(delivery.propose({ ...completed, outcome }), []);
		release(false);
		const late = result("bt-2");
		delivery.defer(late);
		assert.deepEqual(delivery.idle(idle), []);
		// A successful status observation still consumes while wakes are disabled.
		delivery.observe({ id: held.id, status: "killed" });
		assert.deepEqual(delivery.idle(idle), []);
		delivery.startRun();
		assert.deepEqual(delivery.propose(completed), [late]);
		assert.deepEqual(delivery.idle(idle), [late]);
		delivery.sent(late, true);
		assert.deepEqual(delivery.idle(idle), []);
	});
}

test("an aborted reservation before settlement leaves late completion eligible", () => {
	const delivery = createCompletionDelivery();
	const release = delivery.reserve(["bt-1"]);
	release(false);
	assert.deepEqual(delivery.idle(idle), []);
	const late = result("bt-1");
	delivery.defer(late);
	assert.deepEqual(delivery.idle(idle), [late]);
	delivery.sent(late, false);
	delivery.observe({ id: late.id, status: "done" });
	assert.deepEqual(delivery.propose(completed), []);
});

test("shutdown discards held, proposed and failed-send results without reviving stale sends", () => {
	const delivery = createCompletionDelivery();
	const held = result("bt-1");
	const release = delivery.reserve([held.id]);
	delivery.defer(held);
	const failed = result("bt-2");
	delivery.defer(failed);
	assert.deepEqual(delivery.propose(completed), [failed]);
	assert.deepEqual(delivery.idle(idle), [failed]);
	delivery.sent(failed, false);
	assert.deepEqual(delivery.idle(idle), [failed]);
	delivery.shutdown();
	delivery.sent(failed, false);
	release(false);
	delivery.defer(result("late-old-session"));
	delivery.startRun();
	assert.deepEqual(delivery.propose(completed), []);
	assert.deepEqual(delivery.idle(idle), []);
	delivery.startSession();
	assert.deepEqual(delivery.idle(idle), []);
	const reloaded = result("bt-1", "new-runtime-delivery");
	delivery.defer(reloaded);
	assert.deepEqual(
		delivery.propose({ ...completed, persisted: [held.details.deliveryId] }),
		[reloaded],
	);
});

test("only final status observations consume, and held acknowledgements wait for release", () => {
	const delivery = createCompletionDelivery();
	const first = result("bt-1");
	delivery.defer(first);
	delivery.observe({ id: first.id, status: "running" });
	assert.deepEqual(delivery.propose(completed), [first]);
	const release = delivery.reserve([first.id]);
	delivery.acknowledge([first.details.deliveryId]);
	release(false);
	// Keep the existing reservation semantics: acknowledgement only examines
	// eligible results, so the branch fact is supplied again after release.
	assert.deepEqual(delivery.propose(completed), [first]);
	assert.deepEqual(
		delivery.propose({
			...completed,
			outcome: "error",
			persisted: [first.details.deliveryId],
		}),
		[],
	);
	delivery.startRun();
	assert.deepEqual(delivery.idle(idle), []);
	const second = result("bt-2");
	delivery.defer(second);
	delivery.observe({ id: second.id, status: "failed" });
	assert.deepEqual(delivery.propose(completed), []);
});
