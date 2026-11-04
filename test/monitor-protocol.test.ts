import assert from "node:assert/strict";
import test from "node:test";
import { createMonitorParser } from "../src/monitor-protocol.ts";

function harness() {
	const events: unknown[] = [],
		errors: string[] = [];
	const parser = createMonitorParser({
		onEvent: (e) => events.push(e),
		onError: (e) => errors.push(e),
	});
	return { ...parser, events, errors };
}
test("split prefix, multiple events, CRLF, Unicode and final unterminated event", () => {
	const p = harness();
	p.push("ordinary log\n@@mon");
	p.push(
		'itor {"type":"progress","completed":30,"total":100}\r\n@@monitor {"type":"failure","item":"文',
	);
	p.push('書","message":"failed"}');
	p.finish();
	p.finish();
	assert.deepEqual(p.events, [
		{ type: "progress", completed: 30, total: 100 },
		{ type: "failure", item: "文書", message: "failed" },
	]);
	assert.deepEqual(p.errors, []);
});
test("ordinary huge lines are discarded incrementally without consuming later events", () => {
	const p = harness();
	for (let i = 0; i < 100; i++) p.push("x".repeat(65536));
	p.push('\nnot @@monitor {}\n@@monitor {"type":"progress","completed":0}\n');
	assert.deepEqual(p.events, [{ type: "progress", completed: 0 }]);
	assert.equal(p.errors.length, 0);
});
test("oversized prefixed line fails once and parser becomes inert", () => {
	const p = harness();
	p.push("@@monitor " + "x".repeat(16384));
	p.push("\n@@monitor {}\n");
	p.finish();
	assert.equal(p.errors.length, 1);
	assert.equal(p.events.length, 0);
});
for (const value of [
	null,
	[],
	{},
	{ type: "unknown" },
	{ type: "progress", completed: -1 },
	{ type: "progress", completed: 0.5 },
	{ type: "progress", completed: 9007199254740992 },
	{ type: "progress", completed: 2, total: 1 },
	{ type: "progress", completed: 1, extra: true },
	{ type: "failure", item: "" },
	{ type: "failure", item: 31 },
	{ type: "failure", item: "x", reason: "other" },
	{ type: "failure", item: "文".repeat(100) },
	{ type: "progress", completed: 1, message: "x".repeat(1025) },
]) {
	test(`rejects invalid event ${JSON.stringify(value).slice(0, 100)}`, () => {
		const p = harness();
		p.push(`@@monitor ${JSON.stringify(value)}\n`);
		assert.equal(p.errors.length, 1);
		assert.equal(p.events.length, 0);
	});
}
test("invalid JSON is fatal and finishing prevents further events", () => {
	const p = harness();
	p.push("@@monitor {bad}\n");
	p.finish();
	assert.equal(p.errors.length, 1);
	const q = harness();
	q.finish();
	q.push('@@monitor {"type":"progress","completed":1}\n');
	assert.equal(q.events.length, 0);
});
