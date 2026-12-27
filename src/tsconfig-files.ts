import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { CliError } from "@antelopejs/core/cli";
import { isPlainObject } from "./internal/plain-object";
import { isTextList } from "./internal/text-list";

const FILES_SCRIPT = "./tsconfig-files.mjs";
const runFile = promisify(execFile);

/** What {@link readTsconfig} reads of a tsconfig. */
export interface Tsconfig {
  /**
   * The absolute path of every file it includes: the files of its program
   * without those they import.
   */
  files: string[];
  /** The type packages it names, none when it names none. */
  types?: string[];
  /** The absolute path of the folders it takes type packages from. */
  typeRoots?: string[];
}

function parseTsconfig(text: string): Tsconfig | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isPlainObject(parsed) || !isTextList(parsed.files)) return undefined;
  const { files, types, typeRoots } = parsed;
  return {
    files,
    types: isTextList(types) ? types : undefined,
    typeRoots: isTextList(typeRoots) ? typeRoots : undefined,
  };
}

/**
 * Reads `config`, a tsconfig of `workspace` or the absolute path of another,
 * as TypeScript does.
 */
export async function readTsconfig(
  workspace: string,
  config: string,
): Promise<Tsconfig> {
  const unread = (reason: string) =>
    new CliError({
      title: `${config} could not be read`,
      reason,
    });
  let stdout: string;
  try {
    ({ stdout } = await runFile(process.execPath, [FILES_SCRIPT, config], {
      cwd: workspace,
      maxBuffer: Number.POSITIVE_INFINITY,
    }));
  } catch (error) {
    throw unread(error instanceof Error ? error.message : String(error));
  }
  const tsconfig = parseTsconfig(stdout);
  if (!tsconfig) throw unread(`${FILES_SCRIPT} printed no list of paths.`);
  return {
    ...tsconfig,
    files: tsconfig.files.map((file) => resolve(workspace, file)),
  };
}
