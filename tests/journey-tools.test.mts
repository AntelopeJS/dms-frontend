import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { runCli, startCli } from "../e2e/cli-run.mjs";
import { startFakeBackend } from "../e2e/proxy-satellite.mjs";

/** Prints one check mark on each stream, its bytes in two writes. */
const SPLIT_SYMBOL = `
const bytes = Buffer.from("✔");
for (const stream of [process.stdout, process.stderr]) {
  stream.write(bytes.subarray(0, 1));
  setTimeout(() => stream.write(bytes.subarray(1)), 200);
}
`;

void it("keeps a symbol whose bytes a process prints in two chunks", async () => {
  const folder = mkdtempSync(join(tmpdir(), "dms-journey-tools-"));
  const script = join(folder, "dist", "index.js");
  mkdirSync(join(folder, "dist"));
  writeFileSync(script, SPLIT_SYMBOL);
  const run = { journey: "tools", state: { dir: folder, renderer: folder } };
  try {
    const { stdout, stderr } = await runCli(run, []);
    assert.deepEqual([stdout, stderr], ["✔", "✔"]);
    const started = startCli(run, []);
    await started.exited;
    assert.deepEqual([started.stdout(), started.stderr()], ["✔", "✔"]);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

void it("prints why a fake backend did not answer", async (context) => {
  const printed = context.mock.method(console, "error", () => undefined);
  const failure = new Error("the handler failed");
  const backend = await startFakeBackend(async () => {
    throw failure;
  });
  try {
    await assert.rejects(fetch(`${backend.url}/api/items`));
    assert.deepEqual(
      printed.mock.calls.map((call) => call.arguments),
      [["The fake backend failed to answer GET /api/items", failure]],
    );
  } finally {
    await backend.close();
  }
});
