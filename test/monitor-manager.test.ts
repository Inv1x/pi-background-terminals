import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import type { TerminalSnapshot } from "../src/domain.ts";
import { createTerminalManager } from "../src/manager.ts";
import type { MonitorConfig } from "../src/monitor-types.ts";

const config: MonitorConfig = {
	intervalSeconds: 1,
	timeoutSeconds: 10,
	errorPolicy: "continue-on-error",
	itemTimeoutEnabled: false,
	itemTimeoutSeconds: 120,
};
function command(script: string) {
	return `node -e "eval(Buffer.from('${Buffer.from(script).toString("base64")}','base64').toString())"`;
}
async function eventually(check: () => boolean | Promise<boolean>) {
	const end = Date.now() + 6000;
	while (!(await check())) {
		assert.ok(Date.now() < end, "condition timed out");
		await new Promise((r) => setTimeout(r, 10));
	}
}
function clock() {
	let now = 0;
	let counter = 0;
	const timers = new Map<number, { at: number; fn: () => void }>();
	return {
		now: () => now,
		setTimeout(fn: () => void, ms: number) {
			const id = ++counter;
			timers.set(id, { at: now + ms, fn });
			return id as unknown as ReturnType<typeof setTimeout>;
		},
		clearTimeout(id: ReturnType<typeof setTimeout>) {
			timers.delete(id as unknown as number);
		},
		advance(ms: number) {
			now += ms;
			const ready = [...timers].filter(([, v]) => v.at <= now);
			for (const [id, v] of ready) {
				if (timers.delete(id)) v.fn();
			}
		},
		size: () => timers.size,
		delays: () => [...timers.values()].map((t) => t.at - now),
	};
}

test("periodic unchanged progress and immediate final have detached snapshots and cleaned timers", async () => {
	const c = clock();
	const m = createTerminalManager({ monitorClock: c });
	const reports: TerminalSnapshot[] = [],
		ends: TerminalSnapshot[] = [];
	m.view.setOnMonitorReport((s) => reports.push(s));
	m.view.setOnSettled((s) => ends.push(s));
	try {
		const s = await m.start({
			command: command(
				`console.log('@@monitor {"type":"progress","completed":30,"total":100}');setInterval(()=>{},1000)`,
			),
			title: "monitor",
			cwd: process.cwd(),
			monitor: config,
		});
		await eventually(() => m.view.get(s.id)?.monitor?.completed === 30);
		c.advance(1000);
		c.advance(1000);
		assert.equal(reports.length, 2);
		assert.equal(reports[0].monitor?.completed, 30);
		assert.ok(
			(reports[1].monitor?.revision ?? 0) > (reports[0].monitor?.revision ?? 0),
		);
		const killed = await m.kill([s.id]);
		assert.equal(killed[0].monitor?.reason, "cancelled");
		assert.equal(ends.length, 1);
		assert.equal(c.size(), 0);
		c.advance(10000);
		assert.equal(reports.length, 2);
	} finally {
		await m.disposeAll();
	}
});
for (const policy of ["fail-fast", "continue-on-error"] as const)
	test(`${policy} item failures never succeed with exit zero`, async () => {
		const m = createTerminalManager({ settledRetentionMs: 100 });
		const ends: TerminalSnapshot[] = [];
		m.view.setOnSettled((s) => ends.push(s));
		try {
			const script =
				policy === "fail-fast"
					? `console.log('@@monitor {"type":"failure","item":"31"}');setInterval(()=>{},1000)`
					: `for(const item of ['31','61','77'])console.log('@@monitor '+JSON.stringify({type:'failure',item}));process.stdout.write('@@monitor {"type":"progress","completed":100,"total":100}');`;
			const s = await m.start({
				command: command(script),
				title: policy,
				cwd: process.cwd(),
				monitor: { ...config, errorPolicy: policy },
			});
			await eventually(() => ends.length === 1);
			const end = ends[0];
			assert.equal(end.status, "failed");
			assert.equal(end.monitor?.reason, "item-failure");
			assert.equal(end.monitor?.failures.count, policy === "fail-fast" ? 1 : 3);
			const log = end.monitor?.failures.logPath;
			assert.ok(log && fs.existsSync(log));
			await eventually(() => !m.view.get(s.id));
			assert.equal(fs.existsSync(log), false);
		} finally {
			await m.disposeAll();
		}
	});
test("timeout is failed, huge durations do not overflow, no progress is invented", async () => {
	const c = clock(),
		m = createTerminalManager({ monitorClock: c });
	const reports: TerminalSnapshot[] = [];
	m.view.setOnMonitorReport((s) => reports.push(s));
	try {
		const s = await m.start({
			command: command("setInterval(()=>{},1000)"),
			title: "deadline",
			cwd: process.cwd(),
			monitor: { ...config, timeoutSeconds: 3_000_000 },
		});
		await eventually(() => c.size() === 2);
		assert.ok(c.delays().includes(2147483647));
		c.advance(1000);
		assert.equal(reports[0].monitor?.completed, undefined);
		c.advance(3_000_000_000);
		await eventually(() => m.view.get(s.id)?.status !== "running");
		assert.equal(m.view.get(s.id)?.monitor?.reason, "timeout");
		assert.equal(m.view.get(s.id)?.status, "failed");
		assert.equal(c.size(), 0);
	} finally {
		await m.disposeAll();
	}
});
test("stdout final event is parsed, stderr error is ordinary and invalid protocol fails", async () => {
	const m = createTerminalManager();
	try {
		for (const [script, status, reason] of [
			[
				`console.error('error');process.stdout.write('@@monitor {"type":"progress","completed":0,"total":0}')`,
				"done",
				"exit",
			],
			[
				`console.log('@@monitor {bad}');setInterval(()=>{},1000)`,
				"failed",
				"protocol-error",
			],
			[
				`console.log('@@monitor {"type":"progress","completed":1,"total":2}')`,
				"failed",
				"incomplete-progress",
			],
		] as const) {
			const s = await m.start({
				command: command(script),
				title: "finish",
				cwd: process.cwd(),
				monitor: config,
			});
			await eventually(() => m.view.get(s.id)?.status !== "running");
			assert.equal(m.view.get(s.id)?.status, status);
			assert.equal(m.view.get(s.id)?.monitor?.reason, reason);
		}
	} finally {
		await m.disposeAll();
	}
});
test("child-only item timeout configuration overrides ambient without enabling from duration", async () => {
	const m = createTerminalManager();
	try {
		for (const [enabled, seconds] of [
			[false, 120],
			[true, 120],
			[false, 5],
			[true, 5],
		] as const) {
			const s = await m.start({
				command: command(
					`console.log(JSON.stringify([process.env.PI_MONITOR_ERROR_POLICY,process.env.PI_MONITOR_ITEM_TIMEOUT_ENABLED,process.env.PI_MONITOR_ITEM_TIMEOUT_SECONDS,process.env.PI_SESSION_ID]))`,
				),
				title: "env",
				cwd: process.cwd(),
				monitor: {
					...config,
					itemTimeoutEnabled: enabled,
					itemTimeoutSeconds: seconds,
				},
			});
			await eventually(() => m.view.get(s.id)?.status !== "running");
			assert.deepEqual(JSON.parse(m.view.get(s.id)!.stdout.text), [
				"continue-on-error",
				String(enabled),
				String(seconds),
				null,
			]);
		}
		assert.equal(process.env.PI_MONITOR_ITEM_TIMEOUT_ENABLED, undefined);
	} finally {
		await m.disposeAll();
	}
});
for (const [enabled, seconds, policy] of [
	[false, 120, "continue-on-error"],
	[true, 120, "continue-on-error"],
	[false, 1, "continue-on-error"],
	[true, 1, "continue-on-error"],
	[true, 1, "fail-fast"],
] as const)
	test(`documented producer cancels timed-out work: ${enabled}/${seconds}/${policy}`, async () => {
		const m = createTerminalManager();
		try {
			const s = await m.start({
				command: "node examples/monitor-batch.mjs",
				cwd: process.cwd(),
				title: "cooperative example",
				monitor: {
					...config,
					itemTimeoutEnabled: enabled,
					itemTimeoutSeconds: seconds,
					errorPolicy: policy,
				},
			});
			await eventually(() => m.view.get(s.id)?.status !== "running");
			const end = m.view.get(s.id)!;
			if (enabled && seconds === 1) {
				assert.equal(end.status, "failed");
				assert.equal(end.monitor?.failures.preview[0].item, "31");
				assert.equal(end.monitor?.failures.preview[0].reason, "timeout");
				assert.doesNotMatch(end.stdout.text, /Finished item 31/);
				if (policy === "continue-on-error") {
					assert.match(end.stdout.text, /Finished item 32/);
					assert.equal(end.monitor?.completed, 3);
				}
			} else {
				assert.equal(end.status, "done");
				assert.equal(end.monitor?.completed, 3);
				assert.match(end.stdout.text, /Finished item 31/);
			}
		} finally {
			await m.disposeAll();
		}
	});

test("retention expiry notifies delivery policy once per monitor, never ordinary terminals", async () => {
	const m = createTerminalManager({ settledRetentionMs: 50 });
	const expired: string[] = [];
	m.view.setOnMonitorExpired((id) => expired.push(id));
	try {
		const a = await m.start({
			command: command(""),
			cwd: process.cwd(),
			title: "monitor",
			monitor: config,
		});
		await m.start({
			command: command(""),
			cwd: process.cwd(),
			title: "ordinary",
		});
		await eventually(() => m.view.size() === 0);
		assert.deepEqual(expired, [a.id]);
	} finally {
		await m.disposeAll();
	}
});

test("invalid monitor configuration never creates a process", async () => {
	const m = createTerminalManager();
	try {
		for (const n of [0, NaN, Infinity, Number.MAX_VALUE])
			await assert.rejects(
				m.start({
					command: 'node -e ""',
					cwd: process.cwd(),
					title: "invalid",
					monitor: { ...config, timeoutSeconds: n },
				}),
			);
		assert.equal(m.view.size(), 0);
	} finally {
		await m.disposeAll();
	}
});

test("large report interval waits for its actual deadline and delayed ticks never replay", async () => {
	const c = clock(),
		m = createTerminalManager({ monitorClock: c });
	const reports: TerminalSnapshot[] = [];
	m.view.setOnMonitorReport((s) => reports.push(s));
	try {
		await m.start({
			command: command("setInterval(()=>{},1000)"),
			title: "long interval",
			cwd: process.cwd(),
			monitor: {
				...config,
				intervalSeconds: 3_000_000,
				timeoutSeconds: 4_000_000,
			},
		});
		await eventually(() => c.size() === 2);
		c.advance(2147483647);
		assert.equal(reports.length, 0);
		c.advance(900_000_000);
		assert.equal(reports.length, 1);
		c.advance(10_000_000);
		assert.equal(reports.length, 1);
	} finally {
		await m.disposeAll();
		assert.equal(c.size(), 0);
	}
});
test("monitors share ordinary running and tracked limits", async () => {
	const m = createTerminalManager({ maxTracked: 2 });
	try {
		await m.start({
			command: command("setInterval(()=>{},1000)"),
			cwd: process.cwd(),
			title: "ordinary",
		});
		await m.start({
			command: command("setInterval(()=>{},1000)"),
			cwd: process.cwd(),
			title: "monitor",
			monitor: config,
		});
		await assert.rejects(
			m.start({
				command: 'node -e ""',
				cwd: process.cwd(),
				title: "over",
				monitor: config,
			}),
			/retained/,
		);
		assert.equal(m.view.runningCount(), 2);
	} finally {
		await m.disposeAll();
	}
});
