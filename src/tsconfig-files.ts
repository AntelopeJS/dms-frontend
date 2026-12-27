import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { CliError } from "@antelopejs/core/cli";
import { isTextList } from "./internal/text-list";

const FILES_SCRIPT = "./tsconfig-files.mjs";
const runFile = promisify(execFile);

function parseFiles(text: string): string[] | undefined {
  try {
    const files: unknown = JSON.parse(text);
    return isTextList(files) ? files : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The absolute path of every file `config`, a tsconfig of `workspace`,
 * includes, as TypeScript reads that config: the files of its program
 * without those they import.
 */
export async function listTsconfigFiles(
  workspace: string,
  config: string,
): Promise<string[]> {
  const unlisted = (reason: string) =>
    new CliError({
      title: `The files of ${config} could not be listed`,
      reason,
    });
  let stdout: string;
  try {
    ({ stdout } = await runFile(process.execPath, [FILES_SCRIPT, config], {
      cwd: workspace,
      maxBuffer: Number.POSITIVE_INFINITY,
    }));
  } catch (error) {
    throw unlisted(error instanceof Error ? error.message : String(error));
  }
  const files = parseFiles(stdout);
  if (!files) throw unlisted(`${FILES_SCRIPT} printed no list of paths.`);
  return files.map((file) => resolve(workspace, file));
}
