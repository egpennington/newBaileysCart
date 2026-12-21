/**
 * WP-D foundational proof F-3 (CM-WPD-IMPLEMENT-01 §5): atomic subject-level exclusion.
 *
 * Several separate Node processes race to create the same lock file with the exclusive flag
 * (`wx`, the primitive R5 §4.5 uses for `<recordId>.subject.lock`), all released at the same
 * instant. Exactly one may win each round. Runs natively on Windows (NTFS) locally and on Linux in
 * FORGE. The WP-D lock module (src/ops/correlationStore.ts) is exercised separately; this test pins
 * the operating-system guarantee it relies on.
 */
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

const CHILD = `
const fs = require("node:fs");
const [lockPath, startAt] = process.argv.slice(1);
while (Date.now() < Number(startAt)) { /* barrier: spin until the common start instant */ }
try { const fd = fs.openSync(lockPath, "wx"); fs.writeSync(fd, String(process.pid)); fs.closeSync(fd); process.stdout.write("WON"); }
catch (e) { process.stdout.write(e && e.code === "EEXIST" ? "LOST" : "ERR:" + (e && e.code)); }
`;

function race(lockPath: string, processes: number): Promise<string[]> {
  const startAt = Date.now() + 1500; // enough for every process to be spawned and spinning
  return Promise.all(
    Array.from({ length: processes }, () =>
      new Promise<string>((resolve, reject) => {
        const p = spawn(process.execPath, ["-e", CHILD, lockPath, String(startAt)], { stdio: ["ignore", "pipe", "pipe"] });
        let out = "";
        p.stdout.on("data", (b: Buffer) => (out += b.toString()));
        p.on("error", reject);
        p.on("exit", () => resolve(out));
      }),
    ),
  );
}

test("F-3: exclusive create (wx) admits exactly one of N concurrent processes per round", { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "wpd-lock-"));
  try {
    const rounds = 10;
    const processes = 6;
    for (let r = 0; r < rounds; r++) {
      const lockPath = path.join(dir, `subject-${r}.subject.lock`);
      const results = await race(lockPath, processes);
      const won = results.filter((x) => x === "WON").length;
      const lost = results.filter((x) => x === "LOST").length;
      assert.deepEqual({ won, lost, other: results.length - won - lost }, { won: 1, lost: processes - 1, other: 0 }, `round ${r}: exactly one winner (${results.join(",")})`);
    }
    assert.equal(readdirSync(dir).length, rounds, "one lock file per round, none extra");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
