import assert from "node:assert/strict";
import test from "node:test";
import { createFailureLedger } from "../src/monitor-failures.ts";
import { createMonitorState } from "../src/monitor-state.ts";
import type { MonitorConfig } from "../src/monitor-types.ts";
export const config: MonitorConfig = {
	intervalSeconds: 30,
	timeoutSeconds: 1800,
	errorPolicy: "continue-on-error",
	itemTimeoutEnabled: false,
	itemTimeoutSeconds: 120,
};
function state(policy: MonitorConfig["errorPolicy"] = "continue-on-error") {
	return createMonitorState(
		{ ...config, errorPolicy: policy },
		createFailureLedger({ reserveBytes: () => true, releaseBytes: () => {} }),
	);
}
test("monotonic progress preserves total and failure events do not increment count", () => {
	const s = state();
	s.accept({ type: "progress", completed: 30, total: 100 });
	s.accept({ type: "progress", completed: 60 });
	for (const item of ["31", "61", "77"]) s.accept({ type: "failure", item });
	assert.equal(s.snapshot().completed, 60);
	assert.equal(s.snapshot().total, 100);
	assert.equal(s.snapshot().failures.count, 3);
	assert.equal(
		s.finalize({ exitCode: 0, processErrored: false }).status,
		"failed",
	);
});
for (const event of [
	{ type: "progress" as const, completed: 29 },
	{ type: "progress" as const, completed: 31, total: 101 },
	{ type: "progress" as const, completed: 101 },
])
	test("invalid cross-event progress fails " + JSON.stringify(event), () => {
		const s = state();
		s.accept({ type: "progress", completed: 30, total: 100 });
		assert.equal(s.accept(event).stop, "protocol-error");
	});
test("unknown total can become fixed, zero total succeeds, incomplete total fails", () => {
	const s = state();
	s.accept({ type: "progress", completed: 1 });
	s.accept({ type: "progress", completed: 1, total: 2 });
	assert.equal(
		s.finalize({ exitCode: 0, processErrored: false }).monitor.reason,
		"incomplete-progress",
	);
	const z = state();
	z.accept({ type: "progress", completed: 0, total: 0 });
	assert.equal(
		z.finalize({ exitCode: 0, processErrored: false }).status,
		"done",
	);
	const n = state();
	assert.equal(n.snapshot().completed, undefined);
	assert.equal(
		n.finalize({ exitCode: 0, processErrored: false }).status,
		"done",
	);
});
test("fail-fast retains first stop reason and finalization freezes state", () => {
	const s = state("fail-fast");
	assert.equal(s.accept({ type: "failure", item: "31" }).stop, "item-failure");
	const end = s.finalize({ processErrored: false, stopReason: "cancelled" });
	assert.equal(end.status, "failed");
	assert.equal(end.monitor.reason, "item-failure");
	assert.deepEqual(s.finalize({ exitCode: 0, processErrored: false }), end);
	s.tick();
	s.accept({ type: "progress", completed: 100 });
	assert.deepEqual(s.snapshot(), end.monitor);
});
