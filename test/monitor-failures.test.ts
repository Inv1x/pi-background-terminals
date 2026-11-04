import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test, { mock } from "node:test";
import { createFailureLedger } from "../src/monitor-failures.ts";

for (const limit of ["identity", "bytes", "budget", "partial-write"] as const)
	test(`previously recorded failures remain inspectable after ${limit} exhaustion`, () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "monitor-prefix-")),
			file = path.join(dir, "failures");
		let allow = true;
		const ledger = createFailureLedger({
			path: file,
			maxFailures: limit === "identity" ? 11 : undefined,
			maxBytes: limit === "bytes" ? 155 : undefined,
			reserveBytes: () => allow,
			releaseBytes: () => {},
		});
		const originalWrite = fs.writeSync;
		let mocked: ReturnType<typeof mock.method> | undefined;
		try {
			for (let n = 0; n < 11; n++)
				assert.equal(ledger.add({ item: String(n) }).added, true);
			const before = fs.readFileSync(file, "utf8");
			if (limit === "budget") allow = false;
			if (limit === "partial-write") {
				mocked = mock.method(
					fs,
					"writeSync",
					(fd: number, data: Uint8Array, offset: number, length: number) => {
						originalWrite(fd, data, offset, Math.min(length, 3));
						throw new Error("disk full after partial write");
					},
				);
				syncBuiltinESMExports();
			}
			assert.ok(ledger.add({ item: "next" }).error);
			const snap = ledger.snapshot();
			assert.equal(snap.accountingComplete, false);
			assert.equal(snap.count, 11);
			assert.equal(snap.preview.length, 10);
			assert.equal(snap.logPath, file);
			assert.equal(fs.readFileSync(file, "utf8"), before);
			assert.equal(JSON.parse(before.trim().split("\n")[10]).item, "10");
		} finally {
			mocked?.mock.restore();
			syncBuiltinESMExports();
			ledger.dispose();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

test("records distinct identities and Unicode privately, releases storage on dispose", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "monitor-ledger-"));
	const file = path.join(dir, "failures");
	let bytes = 0;
	const ledger = createFailureLedger({
		path: file,
		reserveBytes: (n) => {
			bytes += n;
			return true;
		},
		releaseBytes: (n) => {
			bytes -= n;
		},
	});
	try {
		for (const item of ["31", "61", "77", "文書"])
			assert.equal(ledger.add({ item, message: "failed" }).added, true);
		assert.equal(ledger.add({ item: "31", message: "different" }).added, false);
		assert.equal(ledger.snapshot().count, 4);
		assert.equal(ledger.snapshot().preview[0].message, "failed");
		assert.equal(fs.readFileSync(file, "utf8").trim().split("\n").length, 4);
		if (process.platform !== "win32")
			assert.equal(fs.statSync(file).mode & 0o777, 0o600);
		assert.ok(bytes > 0);
		ledger.dispose();
		ledger.dispose();
		assert.equal(bytes, 0);
		assert.equal(fs.existsSync(file), false);
	} finally {
		ledger.dispose();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
test("no log preserves ten failures but fails before losing the eleventh", () => {
	const l = createFailureLedger({
		reserveBytes: () => true,
		releaseBytes: () => {},
	});
	for (let i = 0; i < 10; i++)
		assert.equal(l.add({ item: String(i) }).error, undefined);
	assert.ok(l.add({ item: "11" }).error);
	assert.equal(l.snapshot().accountingComplete, false);
	assert.equal(l.snapshot().count, 10);
	l.dispose();
});
for (const kind of ["identity", "bytes", "budget", "disk"])
	test(`${kind} failure stops exact accounting`, () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "monitor-cap-"));
		let bytes = 0;
		const l = createFailureLedger({
			path:
				kind === "disk"
					? path.join(dir, "missing", "file")
					: path.join(dir, "file"),
			maxFailures: kind === "identity" ? 1 : undefined,
			maxBytes: kind === "bytes" ? 1 : undefined,
			reserveBytes: (n) => {
				if (kind === "budget") return false;
				bytes += n;
				return true;
			},
			releaseBytes: (n) => {
				bytes -= n;
			},
		});
		try {
			l.add({ item: "31" });
			const r = l.add({ item: "61" });
			assert.ok(r.error);
			assert.equal(l.snapshot().accountingComplete, false);
			if (kind === "identity") assert.ok(l.snapshot().logPath);
			else assert.equal(l.snapshot().logPath, undefined);
		} finally {
			l.dispose();
			assert.equal(bytes, 0);
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
