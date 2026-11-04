import assert from "node:assert/strict";
import test from "node:test";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionToolContext,
	Theme,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
	type BoundaryResult,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import backgroundTerminals from "../src/index.ts";

function nodeCommand(script: string) {
	const encoded = Buffer.from(script).toString("base64");
	// setup-node puts a shell-safe `node` shim on PATH on every CI platform;
	// avoiding an absolute Program Files path also avoids cmd.exe /s quote folding.
	return `node -e "eval(Buffer.from('${encoded}','base64').toString())"`;
}

async function poll(
	check: () => boolean | Promise<boolean>,
	timeoutMs = 5_000,
) {
	const deadline = Date.now() + timeoutMs;
	while (!(await check())) {
		if (Date.now() >= deadline) return false;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	return true;
}

type ExtensionHandler = (
	event: unknown,
	ctx: ExtensionContext,
) => unknown | Promise<unknown>;

const plainTheme = {
	fg: (_color: string, text: string) => text,
	bg: (_color: string, text: string) => text,
	bold: (text: string) => text,
} as Theme;

function renderedCall(tool: ToolDefinition, args: Record<string, unknown>) {
	assert.ok(tool.renderCall);
	return tool
		.renderCall(args, plainTheme, {} as never)
		.render(160)
		.join("\n");
}

function renderedResult(
	tool: ToolDefinition,
	result: Awaited<ReturnType<ToolDefinition["execute"]>>,
	expanded = true,
) {
	assert.ok(tool.renderResult);
	return tool
		.renderResult(
			result,
			{ expanded, isPartial: false },
			plainTheme,
			{} as never,
		)
		.render(160)
		.join("\n");
}

function assertTerminalLiteral(text: string) {
	assert.doesNotMatch(text, /[\u001b\u009b\u0000\u202A-\u202E\u2066-\u2069]/);
}

function createBoundaryHarness(
	options: { mode?: "tui" | "rpc" | "json" | "print"; hasUI?: boolean } = {},
) {
	const widgets = new Map<string, unknown>();
	const handlers = new Map<string, ExtensionHandler[]>();
	const tools = new Map<string, ToolDefinition>();
	const messages: Array<{ message: unknown; options: unknown }> = [];
	const bus = new Map<string, Set<(data: unknown) => void>>();
	let idle = false;
	let failNextSend = false;
	const manager = SessionManager.inMemory();

	const api = {
		on: (name: string, handler: ExtensionHandler) => {
			const registered = handlers.get(name) ?? [];
			registered.push(handler);
			handlers.set(name, registered);
		},
		registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
		registerCommand: () => {},
		registerMessageRenderer: () => {},
		sendMessage: (message: unknown, options: unknown) => {
			if (failNextSend) {
				failNextSend = false;
				throw new Error("test send failure");
			}
			messages.push({ message, options });
		},
		events: {
			on: (name: string, listener: (data: unknown) => void) => {
				const listeners = bus.get(name) ?? new Set();
				listeners.add(listener);
				bus.set(name, listeners);
				return () => listeners.delete(listener);
			},
			emit: (name: string, data: unknown) => {
				for (const listener of bus.get(name) ?? []) listener(data);
			},
		},
	} as unknown as ExtensionAPI;

	const ctx = {
		cwd: process.cwd(),
		mode: options.mode ?? "json",
		hasUI: options.hasUI ?? false,
		isIdle: () => idle,
		sessionManager: manager,
		tools: [],
		executeTool: async () => {
			throw new Error("Nested tool calls are not expected in this harness");
		},
		ui: {
			theme: { fg: (_color: string, text: string) => text },
			setStatus: () => {},
			setWidget: (key: string, content: unknown) => {
				widgets.set(key, content);
			},
			notify: () => {},
		},
	} as unknown as ExtensionToolContext;

	backgroundTerminals(api);
	const emit = async (name: string, commit = true, outcome = "completed") => {
		let proposal: BoundaryResult | undefined;
		for (const handler of handlers.get(name) ?? []) {
			proposal = (await handler(
				{
					type: name,
					entries: [],
					outcome,
					context: { canContinue: outcome === "completed" },
				},
				ctx,
			)) as BoundaryResult | undefined;
			if (commit)
				for (const entry of proposal?.entries ?? []) {
					if (entry.type === "custom_message") {
						manager.appendCustomMessageEntry(
							entry.customType,
							entry.content,
							entry.display,
							entry.details,
						);
						messages.push({ message: entry, options: { boundary: name } });
					}
				}
		}
		return proposal;
	};

	return {
		ctx,
		tools,
		messages,
		widgets,
		emit,
		failNextSend() {
			failNextSend = true;
		},
		setIdle(value: boolean) {
			idle = value;
		},
	};
}

test("busy agent live widget precedes boundary delivery and is removed at settlement", async () => {
	const h = createBoundaryHarness({ mode: "tui", hasUI: true });
	await h.emit("session_start");
	try {
		const r = await h.tools.get("monitor")!.execute(
			"mon",
			{
				command: nodeCommand(
					`console.log('@@monitor {"type":"progress","completed":30,"total":100}');setInterval(()=>{},1000)`,
				),
				title: "batch",
				working_dir: null,
				interval_seconds: 1,
			},
			undefined,
			undefined,
			h.ctx,
		);
		assert.ok(await poll(() => !!h.widgets.get("background-monitors")));
		assert.equal(h.messages.length, 0);
		const factory = h.widgets.get("background-monitors") as (
			...args: unknown[]
		) => { render(width: number): string[] };
		const component = factory({}, plainTheme);
		assert.match(component.render(80).join("\n"), /30\/100/);
		assert.ok(component.render(20).every((line) => line.length <= 20));
		const progress = await h.emit("turn_end");
		assert.ok(
			progress?.entries?.some((e) => e.type === "custom_message" && e.display),
		);
		const id = (r.details as { id: string }).id;
		await h.tools
			.get("bg_kill")!
			.execute("kill", { ids: [id] }, undefined, undefined, h.ctx);
		assert.equal(h.widgets.get("background-monitors"), undefined);
	} finally {
		await h.emit("session_shutdown");
		assert.equal(h.widgets.get("background-monitors"), undefined);
	}
});
for (const mode of ["json", "print", "rpc"] as const)
	test(`${mode} monitor does not install terminal widgets`, async () => {
		const h = createBoundaryHarness({ mode, hasUI: mode === "rpc" });
		await h.emit("session_start");
		try {
			await h.tools.get("monitor")!.execute(
				"mon",
				{
					command: nodeCommand("setInterval(()=>{},1000)"),
					title: "no ui",
					working_dir: null,
					interval_seconds: 1,
				},
				undefined,
				undefined,
				h.ctx,
			);
			await new Promise((r) => setTimeout(r, 1100));
			assert.equal(h.widgets.size, 0);
		} finally {
			await h.emit("session_shutdown");
			assert.equal(h.widgets.size, 0);
		}
	});

test("monitor defaults and final reports are visible at safe boundaries", async () => {
	const h = createBoundaryHarness();
	await h.emit("session_start");
	try {
		const tool = h.tools.get("monitor");
		assert.ok(tool);
		assert.deepEqual(tool.constrainedSampling, {
			type: "json_schema",
			strict: "prefer",
		});
		const args = {
			command: nodeCommand(
				`console.log('@@monitor {"type":"progress","completed":100,"total":100}')`,
			),
			title: "batch",
			working_dir: null,
		};
		const r = await tool.execute("mon", args, undefined, undefined, h.ctx);
		const details = r.details as {
			id: string;
			monitor: {
				config: {
					intervalSeconds: number;
					timeoutSeconds: number;
					itemTimeoutEnabled: boolean;
					itemTimeoutSeconds: number;
				};
			};
		};
		assert.equal(details.monitor.config.intervalSeconds, 30);
		assert.equal(details.monitor.config.timeoutSeconds, 1800);
		assert.equal(details.monitor.config.itemTimeoutEnabled, false);
		assert.equal(details.monitor.config.itemTimeoutSeconds, 120);
		assert.ok(
			await poll(async () => {
				const list = await h.tools
					.get("bg_list")!
					.execute("list", {}, undefined, undefined, h.ctx);
				return (
					(list.details as { terminals: { status: string }[] }).terminals[0]
						?.status !== "running"
				);
			}),
		);
		const draft = await h.emit("turn_end");
		const report = draft?.entries?.find(
			(e) =>
				e.type === "custom_message" &&
				e.customType === "background-monitor-report",
		);
		assert.ok(report && report.type === "custom_message");
		assert.equal(report.display, true);
		assert.match(String(report.content), /100\/100/);
		await h.emit("turn_end");
		assert.equal(
			h.messages.filter(
				(m) =>
					(m.message as { customType?: string }).customType ===
					"background-monitor-report",
			).length,
			1,
		);
	} finally {
		await h.emit("session_shutdown");
	}
});
test("monitor invalid durations and directory cannot spawn and override alone never enables item timeout", async () => {
	const h = createBoundaryHarness();
	await h.emit("session_start");
	try {
		const tool = h.tools.get("monitor");
		assert.ok(tool);
		for (const timeout of [NaN, Infinity, 0, Number.MAX_VALUE])
			await assert.rejects(
				tool.execute(
					"invalid",
					{
						command: 'node -e ""',
						title: "bad",
						working_dir: null,
						timeout_seconds: timeout,
					},
					undefined,
					undefined,
					h.ctx,
				),
			);
		await assert.rejects(
			tool.execute(
				"invalid",
				{
					command: 'node -e ""',
					title: "bad",
					working_dir: "/definitely-missing-monitor-cwd",
				},
				undefined,
				undefined,
				h.ctx,
			),
			/directory/,
		);
		const r = await tool.execute(
			"override",
			{
				command: nodeCommand("setInterval(()=>{},1000)"),
				title: "override",
				working_dir: null,
				item_timeout_seconds: 5,
			},
			undefined,
			undefined,
			h.ctx,
		);
		const d = r.details as {
			id: string;
			monitor: {
				config: { itemTimeoutEnabled: boolean; itemTimeoutSeconds: number };
			};
		};
		assert.equal(d.monitor.config.itemTimeoutEnabled, false);
		assert.equal(d.monitor.config.itemTimeoutSeconds, 5);
		const killed = await h.tools
			.get("bg_kill")!
			.execute("kill", { ids: [d.id] }, undefined, undefined, h.ctx);
		assert.match(
			String(killed.content[0].type === "text" ? killed.content[0].text : ""),
			/cancelled/,
		);
		const draft = await h.emit("turn_end");
		assert.equal(draft, undefined);
	} finally {
		await h.emit("session_shutdown");
	}
});

test("all extension tool call/result render paths reject title and process-output injection", async (t) => {
	if (process.platform === "win32") {
		t.skip("cmd.exe cannot portably transport the raw control-byte fixture");
		return;
	}
	const harness = createBoundaryHarness();
	await harness.emit("session_start");
	const start = harness.tools.get("bg_start");
	const status = harness.tools.get("bg_status");
	const list = harness.tools.get("bg_list");
	const kill = harness.tools.get("bg_kill");
	assert.ok(start && status && list && kill);
	const osc52 = "\u001b]52;c;c2VjcmV0\u0007";
	const title = `safe-title${osc52}\u001b[2J\u202E\u001b]52;c;unterminated`;
	const output = `visible${osc52}\u001b[31m-red\u001b[0m\u2066\u0000\nlast\u001b[12345`;

	try {
		const startCall = renderedCall(start, {
			command: `hidden-command${osc52}`,
			title,
			working_dir: `/hidden/path${osc52}`,
		});
		assert.doesNotMatch(startCall, /hidden-command|hidden\/path/);
		for (const call of [
			startCall,
			renderedCall(status, { id: `bt-1${osc52}` }),
			renderedCall(list, {}),
			renderedCall(kill, { ids: [`bt-1${osc52}`] }),
		]) {
			assertTerminalLiteral(call);
			assert.doesNotMatch(call, /c2VjcmV0|unterminated/);
		}

		const started = await start.execute(
			"unsafe-start",
			{
				command: nodeCommand(
					`process.stdout.write(${JSON.stringify(output)});setInterval(()=>{},1000)`,
				),
				title,
			},
			undefined,
			undefined,
			harness.ctx,
		);
		assertTerminalLiteral(renderedResult(start, started));
		assertTerminalLiteral(JSON.stringify(started.details));
		assert.doesNotMatch(JSON.stringify(started.details), /c2VjcmV0/);
		const id = (started.details as { id: string }).id;

		let statusResult:
			| Awaited<ReturnType<ToolDefinition["execute"]>>
			| undefined;
		assert.ok(
			await poll(async () => {
				statusResult = await status.execute(
					"unsafe-status",
					{ id },
					undefined,
					undefined,
					harness.ctx,
				);
				return (
					(statusResult.content[0] as { text?: string }).text?.includes(
						"visible",
					) === true
				);
			}),
		);
		assert.ok(statusResult);
		const modelStatusText = (statusResult.content[0] as { text: string }).text;
		assert.match(modelStatusText, /visible-red/);
		const statusText = renderedResult(status, statusResult);
		assertTerminalLiteral(statusText);
		assert.doesNotMatch(
			statusText,
			/visible-red|stdout|stderr|c2VjcmV0|unterminated/,
		);
		assert.equal(statusText, renderedResult(status, statusResult, false));

		const listed = await list.execute(
			"unsafe-list",
			{},
			undefined,
			undefined,
			harness.ctx,
		);
		const modelListText = (listed.content[0] as { text: string }).text;
		assert.match(
			modelListText,
			new RegExp(process.cwd().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
		);
		const listedText = renderedResult(list, listed);
		assertTerminalLiteral(listedText);
		assert.doesNotMatch(listedText, /stdout|stderr/);
		assert.equal(listedText, renderedResult(list, listed, false));
		assertTerminalLiteral(JSON.stringify(listed.details));

		const killed = await kill.execute(
			"unsafe-kill",
			{ ids: [id] },
			undefined,
			undefined,
			harness.ctx,
		);
		assertTerminalLiteral(renderedResult(kill, killed));
		assertTerminalLiteral(JSON.stringify(killed.details));
		await harness.emit("agent_settled");
		assert.equal(
			harness.messages.length,
			0,
			"a successful kill consumes its reserved automatic completion",
		);
	} finally {
		await harness.emit("session_shutdown");
	}
});

test("extension boundary delivers completion exactly once across idle/settled races", async () => {
	const harness = createBoundaryHarness();
	await harness.emit("session_start");
	const start = harness.tools.get("bg_start");
	const list = harness.tools.get("bg_list");
	assert.ok(start && list);

	try {
		harness.setIdle(false);
		const first = await start.execute(
			"call-1",
			{
				command: nodeCommand(
					"process.stdout.write('x'.repeat(100000)+'model-only-output');setTimeout(()=>process.exit(0),80)",
				),
				title: "busy settlement",
			},
			undefined,
			undefined,
			harness.ctx,
		);
		const firstPid = (first.details as { pid?: number }).pid;
		assert.ok(firstPid);
		assert.ok(
			await poll(() => {
				try {
					process.kill(firstPid, 0);
					return false;
				} catch {
					return true;
				}
			}),
		);
		assert.ok(
			await poll(async () => {
				const result = await list.execute(
					"list-1",
					{},
					undefined,
					undefined,
					harness.ctx,
				);
				const terminals = (
					result.details as {
						terminals: Array<{ id: string; status: string }>;
					}
				).terminals;
				return terminals.some(
					(terminal) =>
						terminal.id === (first.details as { id: string }).id &&
						terminal.status !== "running",
				);
			}),
		);
		// Busy completions remain pending until a structural boundary commits.
		assert.equal(harness.messages.length, 0);
		const rejected = await harness.emit("turn_end", false);
		assert.equal(rejected?.continue, true);
		assert.equal(
			harness.messages.length,
			0,
			"a rejected draft must not be acknowledged",
		);
		await harness.emit("agent_before_settle");
		assert.equal(harness.messages.length, 1);
		await harness.emit("turn_start");
		await harness.emit("turn_end");
		assert.equal(harness.messages.length, 1);
		assert.ok(
			(harness.messages[0].message as { content: string }).content.length <
				50_000,
		);
		assert.doesNotMatch(
			(harness.messages[0].message as { content: string }).content,
			/Full log:|pi-background-terminals|\/ps/,
		);
		harness.setIdle(true);
		await harness.emit("agent_settled");
		await harness.emit("agent_settled");
		assert.equal(harness.messages.length, 1);

		const second = await start.execute(
			"call-2",
			{
				command: nodeCommand("setTimeout(()=>process.exit(0),100)"),
				title: "idle settlement",
			},
			undefined,
			undefined,
			harness.ctx,
		);
		assert.ok((second.details as { pid?: number }).pid);
		// This drain happens before settlement; the isIdle fast path must still
		// deliver when settlement wins the other side of the race.
		await harness.emit("agent_settled");
		assert.ok(await poll(() => harness.messages.length === 2));
		await harness.emit("agent_settled");
		assert.equal(harness.messages.length, 2);
		assert.deepEqual(
			harness.messages.map(
				({ message }) => (message as { display?: boolean }).display,
			),
			[false, false],
		);
		assert.match(
			(harness.messages[0].message as { content: string }).content,
			/model-only-output/,
		);
		assert.deepEqual(
			harness.messages.map(({ options }) => options),
			[
				{ boundary: "agent_before_settle" },
				{ deliverAs: "followUp", triggerTurn: true },
			],
		);
	} finally {
		await harness.emit("session_shutdown");
	}
});

test("session shutdown through the extension boundary reaps a running child", async () => {
	const harness = createBoundaryHarness();
	await harness.emit("session_start");
	const start = harness.tools.get("bg_start");
	assert.ok(start);
	let shutdown = false;
	try {
		const result = await start.execute(
			"call-shutdown",
			{
				command: nodeCommand("setInterval(()=>{},1000)"),
				title: "shutdown cleanup",
			},
			undefined,
			undefined,
			harness.ctx,
		);
		const pid = (result.details as { pid?: number }).pid;
		assert.ok(pid);
		await harness.emit("session_shutdown");
		shutdown = true;
		assert.ok(
			await poll(() => {
				try {
					process.kill(pid, 0);
					return false;
				} catch {
					return true;
				}
			}),
			`pid ${pid} was reaped during session_shutdown`,
		);
		await assert.rejects(
			start.execute(
				"stale-session-call",
				{
					command: nodeCommand("setInterval(()=>{},1000)"),
					title: "must not start",
				},
				undefined,
				undefined,
				harness.ctx,
			),
			/session is shutting down/,
		);
	} finally {
		if (!shutdown) await harness.emit("session_shutdown");
	}
});

test("extension retries a failed idle send on the next settled flush", async (t) => {
	const harness = createBoundaryHarness();
	await harness.emit("session_start");
	harness.setIdle(true);
	const errors: unknown[][] = [];
	t.mock.method(console, "error", (...args: unknown[]) => errors.push(args));
	const start = harness.tools.get("bg_start");
	assert.ok(start);
	try {
		harness.failNextSend();
		await start.execute(
			"failed-send",
			{
				command: nodeCommand("process.stdout.write('retry-output')"),
				title: "retry completion",
			},
			undefined,
			undefined,
			harness.ctx,
		);
		assert.ok(await poll(() => errors.length === 1));
		assert.equal(harness.messages.length, 0);
		await harness.emit("agent_settled");
		assert.equal(harness.messages.length, 1);
		assert.match(
			(harness.messages[0].message as { content: string }).content,
			/retry-output/,
		);
		await harness.emit("agent_settled");
		await harness.emit("agent_before_settle");
		assert.equal(harness.messages.length, 1);
	} finally {
		await harness.emit("session_shutdown");
	}
});
