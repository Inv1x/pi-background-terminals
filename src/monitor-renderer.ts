import type { MessageRenderer } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import type { CompletionResult } from "./result-delivery.ts";
import { sanitizeTerminalText } from "./terminal-text.ts";

/** Reports are bounded text, never raw process output; historical rows remain readable. */
export const renderMonitorReportMessage: MessageRenderer<
	CompletionResult["details"]
> = (message, { outputPad }, theme) => {
	const failed = message.details?.status === "failed";
	const box = new Box(outputPad, 1, (line) =>
		theme.bg("customMessageBg", line),
	);
	const text =
		typeof message.content === "string"
			? sanitizeTerminalText(message.content)
			: "Monitor report";
	box.addChild(new Text(theme.fg(failed ? "error" : "accent", text), 0, 0));
	return box;
};
