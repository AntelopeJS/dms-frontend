import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { temporaryDirectory } from "./temporary-directory.mts";

const RECORD = "env.txt";

/**
 * A directory holding a `pnpm` (and a `pnpm.cmd` on Windows) that writes the
 * environment it runs with to `env.txt` in its working directory.
 */
export function envRecordingPnpm(): string {
  const bin = temporaryDirectory("env-recording-pnpm-");
  writeFileSync(join(bin, "pnpm"), `#!/bin/sh\nenv > ${RECORD}\n`);
  chmodSync(join(bin, "pnpm"), 0o755);
  writeFileSync(join(bin, "pnpm.cmd"), `@set > ${RECORD}\r\n`);
  return bin;
}

/**
 * The environment the recording `pnpm` ran with in `directory`, keyed by
 * lowercase name: Windows does not keep the case a variable was set with.
 */
export function recordedEnv(directory: string): Map<string, string> {
  const lines = readFileSync(join(directory, RECORD), "utf8").split(/\r?\n/);
  return new Map(
    lines
      .filter((line) => line.includes("="))
      .map((line) => {
        const at = line.indexOf("=");
        return [line.slice(0, at).toLowerCase(), line.slice(at + 1)];
      }),
  );
}
