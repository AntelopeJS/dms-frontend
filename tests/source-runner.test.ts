import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { temporaryDirectory } from "./fixtures/temporary-directory.mts";
import { readText } from "./helpers/files";

const FIXTURE = join(
  dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "source-runner-node-options.ts",
);
const MEBIBYTE = 2 ** 20;

interface ChildReport {
  nodeOptions: string | null;
  heapLimit: number;
}

function isChildReport(value: unknown): value is ChildReport {
  return (
    typeof value === "object" &&
    value !== null &&
    "nodeOptions" in value &&
    (value.nodeOptions === null || typeof value.nodeOptions === "string") &&
    "heapLimit" in value &&
    typeof value.heapLimit === "number"
  );
}

/** What a process the runner starts sees, the runner itself started with `nodeOptions`. */
function childOfRunner(nodeOptions: string): ChildReport {
  const files = temporaryDirectory("source-runner-");
  const preload = join(files, "preload.cjs");
  writeFileSync(preload, "");
  const report = join(files, "report.json");
  execFileSync(process.execPath, ["--import", "tsx", FIXTURE], {
    stdio: "ignore",
    env: {
      ...process.env,
      NODE_OPTIONS: nodeOptions.replace("<preload>", preload),
      DMS_TEST_REPORT_FILE: report,
    },
  });
  const parsed: unknown = JSON.parse(readText(report));
  assert.ok(isChildReport(parsed), "the child reported its options");
  return parsed;
}

void describe("the Node options of the processes a source runner starts", () => {
  void it("give them the caller's heap size, which a runner that deletes NODE_OPTIONS drops", () => {
    const child = childOfRunner(
      "--require <preload> --max-old-space-size=1234",
    );
    assert.equal(child.nodeOptions, "--max-old-space-size=1234");
    assert.ok(
      child.heapLimit > 1234 * MEBIBYTE && child.heapLimit < 1500 * MEBIBYTE,
      `heap limit ${child.heapLimit / MEBIBYTE} MiB`,
    );
  });

  void it("leave them no NODE_OPTIONS when the caller sets no heap size, which a runner that passes it on keeps", () => {
    assert.equal(childOfRunner("--require <preload>").nodeOptions, null);
  });
});
