import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isPlainObject } from "../../src/internal/plain-object";
import { temporaryDirectory } from "./temporary-directory.mts";

const RECORD = "env.json";

/**
 * Node and not a shell script: `sh` drops the variables whose name is no shell
 * identifier, such as `npm_config_@scope:registry`, before its children see them.
 */
const RECORDER = `#!/usr/bin/env node
require("node:fs").writeFileSync(${JSON.stringify(RECORD)}, JSON.stringify(process.env));
`;

/**
 * A directory holding a `pnpm` (and a `pnpm.cmd` on Windows) that writes the
 * environment it runs with to `env.json` in its working directory.
 */
export function envRecordingPnpm(): string {
  const bin = temporaryDirectory("env-recording-pnpm-");
  writeFileSync(join(bin, "pnpm"), RECORDER);
  chmodSync(join(bin, "pnpm"), 0o755);
  writeFileSync(join(bin, "pnpm.cjs"), RECORDER);
  writeFileSync(join(bin, "pnpm.cmd"), '@node "%~dp0pnpm.cjs"\r\n');
  return bin;
}

/**
 * The environment the recording `pnpm` ran with in `directory`, keyed by
 * lowercase name: Windows does not keep the case a variable was set with.
 */
export function recordedEnv(directory: string): Map<string, string> {
  const env: unknown = JSON.parse(
    readFileSync(join(directory, RECORD), "utf8"),
  );
  if (!isPlainObject(env)) throw new Error(`${RECORD} holds no environment`);
  return new Map(
    Object.entries(env).map(([name, value]) => [
      name.toLowerCase(),
      String(value),
    ]),
  );
}
