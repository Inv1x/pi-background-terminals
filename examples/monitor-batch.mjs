// Run with monitor(command: "node examples/monitor-batch.mjs", ...).
// Replace processItem with an operation that supports cancellation AND awaits cleanup.
import { setTimeout as delay } from "node:timers/promises";

const items = [30, 31, 32];
const enabled = process.env.PI_MONITOR_ITEM_TIMEOUT_ENABLED === "true";
const seconds = Number(process.env.PI_MONITOR_ITEM_TIMEOUT_SECONDS ?? 120);
const policy = process.env.PI_MONITOR_ERROR_POLICY ?? "fail-fast";
const emit = (event) => console.log(`@@monitor ${JSON.stringify(event)}`);
let completed = 0;
let failed = false;

async function processItem(item, signal) {
	// Item 31 is deliberately slower so a 1-second deadline demonstrates timeout.
	await delay(item === 31 ? 1500 : 10, undefined, { signal });
	console.log(`Finished item ${item}`);
}

for (const item of items) {
	const controller = new AbortController();
	let timedOut = false;
	let timer;
	if (enabled) {
		const deadline = Date.now() + seconds * 1000;
		const expire = () => {
			const remaining = deadline - Date.now();
			if (remaining > 0)
				timer = setTimeout(expire, Math.min(remaining, 2147483647));
			else {
				timedOut = true;
				controller.abort();
			}
		};
		expire();
	}
	try {
		// Await the actual operation, not Promise.race: cancellation must finish before
		// processing another item. A real operation must honor the supplied signal.
		await processItem(item, controller.signal);
	} catch (error) {
		failed = true;
		emit({
			type: "failure",
			item: String(item),
			...(timedOut ? { reason: "timeout" } : {}),
			message: timedOut ? `Exceeded ${seconds} seconds` : String(error),
		});
	} finally {
		clearTimeout(timer);
		completed++;
		emit({ type: "progress", completed, total: items.length });
	}
	if (failed && policy === "fail-fast") break;
}
process.exitCode = failed ? 1 : 0;
