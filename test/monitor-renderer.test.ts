import assert from "node:assert/strict";
import test from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { TerminalSnapshot } from "../src/domain.ts";
import { buildMonitorReport } from "../src/monitor-prompt.ts";
import { renderMonitorReportMessage } from "../src/monitor-renderer.ts";
import { messageRenderOptions } from "./fixtures/message-render-options.ts";

test("visible monitor renderer shows progress reason and failure identity safely at narrow widths", () => {
	const snap: TerminalSnapshot = {
		id: "bt-1",
		title: "\u001b[31m文書",
		command: "",
		cwd: "",
		createdAt: Date.now(),
		status: "failed",
		stdout: { text: "", totalBytes: 0, truncatedBytes: 0 },
		stderr: { text: "", totalBytes: 0, truncatedBytes: 0 },
		monitor: {
			config: {
				intervalSeconds: 30,
				timeoutSeconds: 1800,
				errorPolicy: "fail-fast",
				itemTimeoutEnabled: false,
				itemTimeoutSeconds: 120,
			},
			revision: 1,
			completed: 30,
			total: 100,
			reason: "timeout",
			failures: {
				count: 1,
				accountingComplete: true,
				preview: [{ item: "31" }],
			},
		},
	};
	const r = buildMonitorReport(snap, "monitor-final", "d");
	const theme = {
		fg: (_c: string, t: string) => t,
		bg: (_c: string, t: string) => t,
		bold: (t: string) => t,
	} as Theme;
	for (const expanded of [false, true]) {
		const component = renderMonitorReportMessage(
			{
				role: "custom",
				customType: "background-monitor-report",
				content: r.content,
				details: r.details,
				display: true,
				timestamp: Date.now(),
			},
			messageRenderOptions(expanded, 0),
			theme,
		);
		assert.ok(component);
		const lines = component.render(20);
		assert.ok(lines.every((l) => visibleWidth(l) <= 20));
		const text = lines.join("\n");
		assert.doesNotMatch(text, /\u001b/);
		assert.match(text, /31/);
		assert.match(text, /timeout/);
	}
});
