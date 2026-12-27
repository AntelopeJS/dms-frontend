import { existsSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Whether Node was asked to run the module at `moduleUrl`, by its own path or
 * through a symbolic link, rather than to import it. Node names what it runs in
 * `argv[1]`, which is no file when it runs its standard input or `--eval`.
 *
 * @param {string} moduleUrl
 */
export function isEntryPoint(moduleUrl) {
  const entry = process.argv[1];
  return (
    entry !== undefined &&
    existsSync(entry) &&
    realpathSync(entry) === realpathSync(fileURLToPath(moduleUrl))
  );
}
