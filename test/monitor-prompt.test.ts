import assert from "node:assert/strict";
import test from "node:test";
import type { TerminalSnapshot } from "../src/domain.ts";
import {
	buildMonitorReport,
	buildMonitorStartResult,
} from "../src/monitor-prompt.ts";
import {
	buildKillReport,
	buildStatusResult,
	describeTerminal,
} from "../src/prompt.ts";
export function snapshot(): TerminalSnapshot {
	return {
		id: "bt-1",
		title: "文書\u001b[31m",
		command: "run",
		cwd: "/tmp",
		status: "running",
		createdAt: Date.now() - 30000,
		stdout: { text: "", totalBytes: 0, truncatedBytes: 0 },
		stderr: { text: "", totalBytes: 0, truncatedBytes: 0 },
		monitor: {
			config: {
				intervalSeconds: 30,
				timeoutSeconds: 1800,
				errorPolicy: "continue-on-error",
				itemTimeoutEnabled: false,
				itemTimeoutSeconds: 120,
			},
			revision: 2,
			completed: 30,
			total: 100,
			failures: {
				count: 1,
				preview: [{ item: "31", message: "bad\u001b[31m" }],
				accountingComplete: true,
			},
		},
	};
}
test("monitor summaries expose progress failed identities configuration and terminal-literal content", () => {
	const s = snapshot(),
		r = buildMonitorReport(s, "monitor-progress", "delivery");
	assert.match(r.content, /30\s*\/\s*100/);
	assert.match(r.content, /31/);
	assert.match(r.content, /30s/);
	assert.doesNotMatch(r.content, /\u001b/);
	assert.match(buildMonitorStartResult(s), /1800/);
	assert.match(buildStatusResult(s), /30\s*\/\s*100/);
	assert.match(describeTerminal(s), /failed/);
	const kill = buildKillReport([
		{
			id: s.id,
			title: s.title,
			status: "failed",
			wasRunning: true,
			killed: false,
			exit: "exit 0",
			monitor: s.monitor,
		},
	]);
	assert.match(kill, /31/);
});
test("unknown progress incomplete accounting and bounded hostile payloads remain truthful", () => {
	const s = snapshot();
	const m = {
		...s.monitor!,
		completed: undefined,
		total: undefined,
		failures: {
			...s.monitor!.failures,
			count: 10000,
			accountingComplete: false,
			preview: Array.from({ length: 10 }, (_, i) => ({
				item: String(i) + "x".repeat(250),
				message: "x".repeat(1024),
			})),
			logPath: "/tmp/failures",
		},
	};
	const r = buildMonitorReport({ ...s, monitor: m }, "monitor-final", "d");
	assert.ok(Buffer.byteLength(r.content) <= 4096);
	assert.match(r.content, /progress not reported/);
	assert.match(r.content, /incomplete/i);
});
