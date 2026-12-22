import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { text } from "node:stream/consumers";
import { isJsonObject, isStringList, ROOT } from "./source-checks/repository";

const FAILURE_EXIT_CODE = 1;

const NATIVE_TSC = join(
  ROOT,
  "node_modules",
  "@antelopejs",
  "tooling-configs",
  "dist",
  "bin",
  "tsc.mjs",
);

/**
 * A standalone check that writes nothing. `composite` is dropped: it only
 * serves the project reference that lets the lint read
 * `tsconfig.templates.json`, and its rule that every imported file be listed
 * belongs to a `tsc -b` build, which never runs here.
 */
const CHECK_OPTIONS = [
  "--noEmit",
  "--composite",
  "false",
  "--incremental",
  "false",
  "--pretty",
  "false",
  "--extendedDiagnostics",
];

const STATISTICS_BREAK = /\n(?=Files:\s)/;
const TYPES_CHECKED = /^Check time:/m;
const ERROR_BREAK = /\r?\n(?=\S)/;
const ERROR_FILE = /^(.+?)\(\d+,\d+\): error TS\d+:/;

interface CompilerRun {
  status: number | null;
  stdout: string;
  stderr: string;
}

async function runCompiler(...options: string[]): Promise<CompilerRun> {
  const child = spawn(process.execPath, [NATIVE_TSC, ...options], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const closed = new Promise<number | null>((resolveStatus, reject) => {
    child.on("error", reject);
    child.on("close", resolveStatus);
  });
  const [status, stdout, stderr] = await Promise.all([
    closed,
    text(child.stdout),
    text(child.stderr),
  ]);
  return { status, stdout, stderr };
}

function listedFiles(configFile: string, shownConfig: string): Set<string> {
  const config: unknown = JSON.parse(shownConfig);
  const files = isJsonObject(config) && "files" in config ? config.files : [];
  if (!isStringList(files))
    throw new Error(`The files of ${configFile} could not be listed`);
  return new Set(files.map((file) => resolve(dirname(configFile), file)));
}

/**
 * The errors `antelopejs-tsc -p <configFile>` reports, except those in a source
 * file the project only reaches through an import, which is left to the
 * project that lists it: the consumer-compiled template `.ts` files resolve
 * against the generated workspace, so `test:real-source` checks them there.
 * The errors of the project's own files and of its tsconfig chain are kept.
 *
 * A syntax error anywhere stops the compiler before it checks types. When that
 * leaves no error to keep, the whole output is returned instead of a pass.
 */
async function ownFileErrors(configFile: string): Promise<string[]> {
  const shown = await runCompiler("-p", configFile, "--showConfig");
  if (shown.status !== 0) return [shown.stdout + shown.stderr];
  const ownFiles = listedFiles(configFile, shown.stdout);

  const check = await runCompiler("-p", configFile, ...CHECK_OPTIONS);
  const [report = "", statistics = ""] = `\n${check.stdout}`.split(
    STATISTICS_BREAK,
  );
  const errors = report
    .trim()
    .split(ERROR_BREAK)
    .filter((error) => {
      const file = ERROR_FILE.exec(error)?.[1];
      if (file === undefined) return error !== "";
      return file.endsWith(".json") || ownFiles.has(resolve(file));
    });
  if (errors.length > 0 || TYPES_CHECKED.test(statistics)) return errors;
  return [
    "The compiler stopped before it checked the types:",
    check.stdout + check.stderr,
  ];
}

async function main(configFiles: readonly string[]): Promise<void> {
  const projects = await Promise.all(
    configFiles.map(async (configFile) => ({
      configFile,
      errors: await ownFileErrors(configFile),
    })),
  );
  for (const { configFile, errors } of projects) {
    if (errors.length === 0) continue;
    process.stderr.write(`${configFile}:\n${errors.join("\n")}\n`);
    process.exitCode = FAILURE_EXIT_CODE;
  }
}

void main(process.argv.slice(2));
