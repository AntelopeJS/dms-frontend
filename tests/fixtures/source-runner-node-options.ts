import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { startSourceRunner } from "../../src/source-runner";

const REPORT =
  'console.log(JSON.stringify({ nodeOptions: process.env.NODE_OPTIONS ?? null, heapLimit: require("node:v8").getHeapStatistics().heap_size_limit }))';

startSourceRunner(
  async () => {
    writeFileSync(
      process.env.DMS_TEST_REPORT_FILE ?? "",
      execFileSync(process.execPath, ["-e", REPORT], { encoding: "utf8" }),
    );
    return { ok: true };
  },
  () => {},
);
