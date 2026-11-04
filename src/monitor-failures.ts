import fs from "node:fs";
import type { MonitorFailure, MonitorSnapshot } from "./monitor-types.ts";
export interface FailureLedger {
	add(failure: MonitorFailure): { added: boolean; error?: string };
	snapshot(): MonitorSnapshot["failures"];
	dispose(): void;
}
export function createFailureLedger(options: {
	path?: string;
	reserveBytes(bytes: number): boolean;
	releaseBytes(bytes: number): void;
	maxFailures?: number;
	maxBytes?: number;
}): FailureLedger {
	const identities = new Set<string>(),
		preview: MonitorFailure[] = [];
	let fd: number | undefined,
		bytes = 0,
		error: string | undefined,
		logValid = true,
		disposed = false;
	const fail = (message: string) => {
		error = message;
		return { added: false, error };
	};
	return {
		add(failure) {
			if (disposed) return { added: false, error: "Failure ledger is closed" };
			if (error) return { added: false, error };
			if (identities.has(failure.item)) return { added: false };
			if (identities.size >= (options.maxFailures ?? 10_000))
				return fail("Failure identity safety limit reached");
			if (!options.path && preview.length >= 10)
				return fail(
					"Failure log unavailable; cannot preserve further identities",
				);
			if (options.path) {
				const record = JSON.stringify(failure) + "\n",
					size = Buffer.byteLength(record);
				if (bytes + size > (options.maxBytes ?? 10 * 1024 * 1024))
					return fail("Failure log safety limit reached");
				if (!options.reserveBytes(size))
					return fail("Session spill budget cannot preserve failure identity");
				try {
					fd ??= fs.openSync(options.path, "wx", 0o600);
					const data = Buffer.from(record);
					let offset = 0;
					while (offset < data.length) {
						const written = fs.writeSync(
							fd,
							data,
							offset,
							data.length - offset,
						);
						if (!written) throw new Error("No bytes written");
						offset += written;
					}
					bytes += size;
				} catch {
					// A failed append may have written a partial JSON record. Keep the
					// last committed prefix inspectable only after restoring its boundary.
					if (fd !== undefined) {
						try {
							fs.ftruncateSync(fd, bytes);
						} catch {
							logValid = false;
						}
					}
					options.releaseBytes(size);
					return fail(
						"Failure log write failed; complete accounting unavailable",
					);
				}
			}
			identities.add(failure.item);
			if (preview.length < 10) preview.push({ ...failure });
			return { added: true };
		},
		snapshot: () => ({
			count: identities.size,
			preview: preview.map((f) => ({ ...f })),
			...(fd !== undefined && logValid && !disposed
				? { logPath: options.path }
				: {}),
			accountingComplete: !error,
		}),
		dispose() {
			if (disposed) return;
			disposed = true;
			if (fd !== undefined) {
				try {
					fs.closeSync(fd);
				} catch {}
				try {
					fs.rmSync(options.path as string, { force: true });
				} catch {}
			}
			options.releaseBytes(bytes);
			bytes = 0;
			identities.clear();
			preview.length = 0;
		},
	};
}
