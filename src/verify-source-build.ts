import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import {
  CliError,
  getProcessTasks,
  getProcessUi,
  isVerboseRun,
  pluralize,
} from "@antelopejs/core/cli";
import {
  createPathMapper,
  describeChildFailure,
  type PathMapper,
} from "./child-output";
import { BUILD_STEPS, buildStepFailure } from "./commands/build-action";
import {
  type FramedCommandResult,
  installDeps,
  type ResolvedLayer,
  runFramedCommand,
  runWorkspacePnpm,
} from "./common";
import { toPosixPath } from "./fs-sync";
import { HEAP_OPTION } from "./node-options";
import { isTextList } from "./internal/text-list";
import { isPlainObject } from "./internal/plain-object";
import {
  describeTypeCheckErrors,
  errorsInFiles,
  parseTypeCheckOutput,
} from "./typecheck-output";
import { readTsconfig, type Tsconfig } from "./tsconfig-files";
import { VERIFY_SOURCE_COMMAND } from "./verify-source-result";
import type { IncludedFiles, SourceOptions } from "./verify-source-sources";
import { materializeWorkspace } from "./verify-source-workspace";
import {
  reportViteWarnings,
  VITE_LOG_LEVEL_VARIABLE,
  viteLogLevel,
  ViteWarnings,
} from "./vite-output";

export interface VerificationContext {
  workspace: string;
  env: NodeJS.ProcessEnv;
  mapLine: PathMapper;
  warnings: ViteWarnings;
  isVerbose: boolean;
}

/**
 * The bundles a verification builds. Compressing the client assets only
 * matters to a server that ships them, and a verification ships nothing.
 */
const VERIFY_BUILD_STEPS = BUILD_STEPS.filter(
  (step) => step.script !== "build:compress",
);

/**
 * Writes the files Vite generates for the type check, auto-imports.d.ts
 * above all, so the type check can start with the builds instead of after
 * the client bundle.
 */
export async function generateTypeDeclarations(
  context: VerificationContext,
): Promise<void> {
  await getProcessTasks().run(
    "Generating the type declarations",
    async (task) => {
      const result = await runWorkspacePnpm(
        ["--silent", "run", "build:types"],
        {
          name: "types",
          cwd: context.workspace,
          env: context.env,
          mapLine: context.mapLine,
        },
      );
      if (result.code === 0) return;
      task.fail("Type declarations failed");
      throw new CliError(
        describeChildFailure({
          title: "Generating the type declarations failed",
          command: "pnpm run build:types",
          code: result.code,
          lines: result.lines,
          isVerbose: context.isVerbose,
        }),
      );
    },
    { done: "Generated the type declarations" },
  );
}

const AUTO_IMPORTS_DECLARATIONS = "auto-imports.d.ts";
const AUTO_IMPORTS_SNAPSHOT = "auto-imports.verify.d.ts";
const TYPECHECK_CONFIG = "tsconfig.verify.json";

const INCLUDED_FILES_CONFIG = "tsconfig.include.json";
const WORKSPACE_CONFIG = "./tsconfig.json";
const WORKSPACE_PATHS = "./frontend-paths.generated.json";
/**
 * The global declarations and auto-imports the included files are read with:
 * files of their program, but the workspace's, not theirs.
 */
const INCLUDED_FILES_DECLARATIONS = ["globals.d.ts", AUTO_IMPORTS_SNAPSHOT];

/**
 * The compiler options of the included files without a project tsconfig:
 * those of the workspace, reading and checking JavaScript, such as CommonJS
 * tests that `require` the module, with the Node.js types.
 */
function workspaceOptionsForJavaScript(workspace: string) {
  const config: unknown = JSON.parse(
    readFileSync(join(workspace, "tsconfig.json"), "utf8"),
  );
  const options = isPlainObject(config) ? config.compilerOptions : undefined;
  const types =
    isPlainObject(options) && isTextList(options.types) ? options.types : [];
  return { allowJs: true, checkJs: true, types: [...types, "node"] };
}

/** The `node_modules` folders of `folder` and of the folders above it. */
function nodeModulesAbove(folder: string): string[] {
  const parent = dirname(folder);
  return [
    join(folder, "node_modules"),
    ...(parent === folder ? [] : nodeModulesAbove(parent)),
  ];
}

/**
 * Where the program finds the type packages of a project tsconfig. TypeScript
 * looks beside the tsconfig it runs, which is the workspace's: the project's
 * folders come first here. A type package outside `@types`, such as
 * `vitest/globals`, is only found by its name: with no name, or with `*`,
 * TypeScript would load every package of a `node_modules` listed here.
 */
function projectTypeRoots(
  workspace: string,
  path: string,
  { types, typeRoots }: Tsconfig,
): string[] {
  const installed = nodeModulesAbove(dirname(path));
  const declared = (folder: string) => join(folder, "@types");
  return [
    ...(typeRoots ?? installed.map(declared)),
    declared(join(workspace, "node_modules")),
    ...(types && !types.includes("*") ? installed : []),
  ];
}

/** The tsconfig `writeIncludedFilesConfig` writes. */
interface IncludedFilesConfig {
  extends: string[];
  compilerOptions: object;
  files: string[];
  include: string[];
}

/**
 * Writes the tsconfig of the program that type-checks `included`, apart from
 * the modules: a test that stubs an auto-import (`globalThis.useI18n = …`)
 * declares that global in the program it belongs to.
 *
 * The program has the compiler options of the project tsconfig, or those of
 * the workspace for JavaScript, with the workspace's path aliases, global
 * declarations and auto-imports, and the type packages of the project. It
 * emits nothing, so the options that place or keep output (`rootDir`,
 * `composite`, `incremental`) are reset.
 * Without globs, its files are those the project tsconfig includes, listed
 * one by one, since its `files` give way to the workspace declarations.
 */
export async function writeIncludedFilesConfig(
  workspace: string,
  included: IncludedFiles,
): Promise<void> {
  const checkOnly = {
    noEmit: true,
    rootDir: null,
    composite: false,
    incremental: false,
  };
  const { tsconfig } = included;
  const project = tsconfig && (await readTsconfig(workspace, tsconfig));
  const config: IncludedFilesConfig = {
    extends: [tsconfig ?? WORKSPACE_CONFIG, WORKSPACE_PATHS],
    compilerOptions: {
      ...(project
        ? { typeRoots: projectTypeRoots(workspace, tsconfig, project) }
        : workspaceOptionsForJavaScript(workspace)),
      ...checkOnly,
    },
    files: INCLUDED_FILES_DECLARATIONS,
    include:
      included.globs.length > 0 || !project ? included.globs : project.files,
  };
  writeFileSync(
    join(workspace, INCLUDED_FILES_CONFIG),
    `${JSON.stringify(config, null, 2)}\n`,
  );
}

/**
 * The client and SSR builds rewrite auto-imports.d.ts while the type check
 * reads it: the type check reads a copy taken before they start, through a
 * tsconfig of its own, so it never sees a half-written file.
 */
export function snapshotTypeDeclarations(workspace: string): void {
  cpSync(
    join(workspace, AUTO_IMPORTS_DECLARATIONS),
    join(workspace, AUTO_IMPORTS_SNAPSHOT),
  );
  const config: unknown = JSON.parse(
    readFileSync(join(workspace, "tsconfig.json"), "utf8"),
  );
  const listed = isPlainObject(config) ? (config.files ?? []) : undefined;
  if (!isPlainObject(config) || !isTextList(listed))
    throw new CliError({
      title: "The workspace tsconfig.json does not list its files as paths",
    });
  const files = listed.map((file) =>
    file === AUTO_IMPORTS_DECLARATIONS ? AUTO_IMPORTS_SNAPSHOT : file,
  );
  config.files = files;
  if (!files.includes(AUTO_IMPORTS_SNAPSHOT))
    throw new CliError({
      title: `The workspace tsconfig.json does not list ${AUTO_IMPORTS_DECLARATIONS}`,
    });
  writeFileSync(
    join(workspace, TYPECHECK_CONFIG),
    `${JSON.stringify(config, null, 2)}\n`,
  );
}

/**
 * Builds one bundle. `--silent` drops pnpm's script echo and its ELIFECYCLE
 * line: the failure is reported here.
 */
async function buildBundle(
  context: VerificationContext,
  step: (typeof BUILD_STEPS)[number],
): Promise<void> {
  await getProcessTasks().run(
    step.running,
    async (task) => {
      const result = await runWorkspacePnpm(["--silent", "run", step.script], {
        name: step.name,
        cwd: context.workspace,
        env: context.env,
        mapLine: context.mapLine,
        onLine: (line) => context.warnings.read(line),
      });
      if (result.code === 0) return;
      task.fail(step.failed);
      throw buildStepFailure(
        step,
        result,
        context.isVerbose,
        VERIFY_SOURCE_COMMAND,
      );
    },
    { done: step.done },
  );
}

/**
 * Builds the bundles one after another, beside the type check: the client and
 * SSR builds share a Vite command, root, config file and mode, and Vite 8.4
 * refuses a second build of a project that another is running. Every step
 * runs to its end, so a failure is reported once nothing else writes to the
 * screen, and the first failing step, in their usual order, is the one
 * reported.
 */
export async function buildAndTypeCheck(
  context: VerificationContext,
  checksIncludedFiles: boolean,
): Promise<void> {
  const programs = checksIncludedFiles
    ? [MODULES_PROGRAM, INCLUDED_FILES_PROGRAM]
    : [MODULES_PROGRAM];
  const [bundles, typeChecked] = await Promise.all([
    settleInOrder(
      VERIFY_BUILD_STEPS.map((step) => () => buildBundle(context, step)),
    ),
    settleInOrder(programs.map((program) => () => typeCheck(context, program))),
  ]);
  const outcomes = [...bundles, ...typeChecked];
  const failure = outcomes.find((outcome) => outcome.status === "rejected");
  if (failure) throw failure.reason;
  reportViteWarnings(context.warnings, context.isVerbose, getProcessUi());
}

/** Runs `steps` one after another, each to its end whatever the others did. */
async function settleInOrder(
  steps: (() => Promise<void>)[],
): Promise<PromiseSettledResult<void>[]> {
  const settled: PromiseSettledResult<void>[] = [];
  for (const step of steps)
    settled.push(...(await Promise.allSettled([step()])));
  return settled;
}

/** A program the type check runs in the workspace, and the task it shows. */
interface TypeCheckProgram {
  config: string;
  running: string;
  done: string;
  failed: string;
  /**
   * Whether only the errors in its own files fail it: a file it imports is
   * checked by its own program, the modules' or the project's.
   */
  ownFilesOnly: boolean;
}

const MODULES_PROGRAM: TypeCheckProgram = {
  config: TYPECHECK_CONFIG,
  running: "Type checking",
  done: "Type check passed",
  failed: "Type check failed",
  ownFilesOnly: false,
};

const INCLUDED_FILES_PROGRAM: TypeCheckProgram = {
  config: INCLUDED_FILES_CONFIG,
  running: "Type checking the included files",
  done: "Included files type check passed",
  failed: "Included files type check failed",
  ownFilesOnly: true,
};

/**
 * Runs `vue-tsc` in the workspace, with every line of its output read. Without
 * a heap size of the caller's, it gets the loader's: Node's default, 2 GB on
 * an 8 GB machine, is too small for a program that holds the DMS core layer.
 */
function runVueTsc(
  context: VerificationContext,
  args: string[],
  onLine: (line: string) => void,
): Promise<FramedCommandResult> {
  return runFramedCommand(
    process.execPath,
    [
      "--import",
      "./typecheck-loader.mjs",
      "./node_modules/vue-tsc/bin/vue-tsc.js",
      ...args,
    ],
    {
      name: "vue-tsc",
      cwd: context.workspace,
      env: {
        ...context.env,
        NODE_OPTIONS: context.env.NODE_OPTIONS ?? HEAP_OPTION,
      },
      mapLine: context.mapLine,
      onLine,
    },
  );
}

/**
 * The files `program` checks for the project, without those they import nor
 * the workspace declarations it adds, each as the path `vue-tsc` prints for
 * it, relative to the workspace, then mapped.
 */
async function readProgramFiles(
  context: VerificationContext,
  program: TypeCheckProgram,
): Promise<ReadonlySet<string>> {
  const { files } = await readTsconfig(context.workspace, program.config);
  const shown = files
    .map((file) => toPosixPath(relative(context.workspace, file)))
    .filter((file) => !INCLUDED_FILES_DECLARATIONS.includes(file));
  if (shown.length === 0)
    throw new CliError({
      title: "--include and --include-tsconfig select no file to type-check",
      fixes: [
        "Pass --include a glob that matches files of the project, or --include-tsconfig a tsconfig that includes some",
      ],
    });
  return new Set(shown.map((file) => context.mapLine(file)));
}

async function typeCheck(
  context: VerificationContext,
  program: TypeCheckProgram,
): Promise<void> {
  await getProcessTasks().run(
    program.running,
    async (task) => {
      const files = program.ownFilesOnly
        ? await readProgramFiles(context, program)
        : undefined;
      const lines: string[] = [];
      const result = await runVueTsc(
        context,
        ["--project", program.config, "--noEmit", "--pretty"],
        (line) => lines.push(line),
      );
      if (result.code === 0) return;
      const parsed = parseTypeCheckOutput(lines);
      const report =
        files && parsed.errors.length > 0
          ? errorsInFiles(parsed, files)
          : parsed;
      if (report.count === 0 && parsed.errors.length > 0) return;
      const count = report.count > 0 ? [pluralize(report.count, "error")] : [];
      task.fail(
        [program.failed, ...count].join(getProcessUi().symbols.separator),
      );
      throw new CliError(
        describeTypeCheckErrors(report, VERIFY_SOURCE_COMMAND) ??
          describeChildFailure({
            title: program.failed,
            command: "vue-tsc --noEmit",
            code: result.code,
            lines: result.lines,
            isVerbose: context.isVerbose,
          }),
      );
    },
    { done: program.done },
  );
}

/**
 * Materializes `layers` into `workspace`, installs its dependencies without
 * lifecycle scripts, and generates its type declarations.
 */
export async function prepareSourceWorkspace(
  workspace: string,
  layers: ResolvedLayer[],
  options: SourceOptions,
): Promise<VerificationContext> {
  const isVerbose = isVerboseRun();
  const context: VerificationContext = {
    workspace,
    isVerbose,
    mapLine: createPathMapper(workspace, layers),
    warnings: new ViteWarnings(),
    env: { ...process.env, [VITE_LOG_LEVEL_VARIABLE]: viteLogLevel(isVerbose) },
  };
  await getProcessTasks().run(
    `Materializing ${pluralize(layers.length, "module")}`,
    async () =>
      materializeWorkspace(
        workspace,
        layers,
        options.localPackages,
        options.projectDir,
      ),
    { done: `Materialized ${pluralize(layers.length, "module")}` },
  );
  await installDeps(workspace, context.mapLine, ["--ignore-scripts"]);
  await generateTypeDeclarations(context);
  return context;
}
