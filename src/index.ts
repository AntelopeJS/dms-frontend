#!/usr/bin/env node
import {
  formatExamples,
  formatUsageErrors,
  getProcessPalette,
  getProcessUi,
  type HelpExample,
  helpTextWidth,
  isVerboseRun,
  runWithErrorBoundary,
  unbreakable,
  wrapText,
} from "@antelopejs/core/cli";
import { Command } from "commander";
import { CancelledError } from "./cancellation";
import { cmdBuild } from "./commands/build";
import { cmdClean } from "./commands/clean";
import { cmdDev } from "./commands/dev";
import { cmdPrepare } from "./commands/prepare";
import { cmdStart } from "./commands/start";
import { cmdPrepareTypes } from "./commands/prepare-types";
import { cmdVerifySource } from "./commands/verify-source";
import { cmdWorkspaces } from "./commands/workspaces";
import { loadProjectEnv } from "./env-file";
import { ownRelease } from "./internal/own-release";
import { applyDmsHelp, ENVIRONMENT_TOPIC, formatEnvironmentHelp } from "./help";
import { exitAfterOutput, exitOnBrokenPipe, reportStopped } from "./output";
import {
  reportAvailableUpdate,
  startProcessUpdateCheck,
  stripUpdateCheckFlag,
} from "./update-check";

const { version } = ownRelease;

const QUIET_FLAGS = ["-q", "--quiet"];
/**
 * Options shared with `ajs` itself, `--verbose` aside. A run given nothing
 * else prints the help, like a bare `ajs dms`.
 */
const GLOBAL_FLAGS = ["--no-color", ...QUIET_FLAGS];
const VERBOSE_FLAG = "--verbose";
/** Only this spelling takes channels, as in `ajs`: `--verbose=vite`. */
const VERBOSE_ASSIGNMENT = `${VERBOSE_FLAG}=`;
const ALL_CHANNELS = "*";
const END_OF_OPTIONS = "--";

const ROOT_EXAMPLES: HelpExample[] = [
  {
    description: "Inside a project started with ajs project dev",
    command: "ajs dms dev",
  },
  {
    description:
      "Build for production from the project root, without a backend",
    command: "ajs dms build",
  },
  {
    description: "Serve the build against its backend, on another port",
    command: "ajs dms start -b https://api.example.com -p 3001",
  },
];

function describeVersion(version: string, width: number): string {
  const name = `ajs dms ${version}`;
  const line = [
    unbreakable(name),
    "DMS frontend for AntelopeJS (Vue 3, Vite, Inertia)",
  ].join(getProcessUi().symbols.separator);
  const [first, ...rest] = wrapText(line, width);
  const title = first.replace(name, getProcessPalette("result").bold(name));
  return `${[title, ...rest].join("\n")}\n`;
}

function describeHelpFooter(width: number): string {
  const pointer =
    `Run ${unbreakable("ajs dms <command> --help")} for its options and examples, and ` +
    `${unbreakable(`ajs dms help ${ENVIRONMENT_TOPIC}`)} for the variables read from the environment.`;
  return [
    "",
    formatExamples(ROOT_EXAMPLES, width),
    "",
    ...wrapText(pointer, width),
  ].join("\n");
}

/** Whether `arg` is a global flag, once `--verbose` is spelled `--verbose=*`. */
function isGlobalFlag(arg: string): boolean {
  return GLOBAL_FLAGS.includes(arg) || arg.startsWith(VERBOSE_ASSIGNMENT);
}

/** The arguments, global flags aside. */
function ownArguments(args: string[]): string[] {
  return args.filter((arg) => !isGlobalFlag(arg));
}

/** The options of the command line, without the operands after `--`. */
function optionArguments(args: string[]): string[] {
  const end = args.indexOf(END_OF_OPTIONS);
  return end === -1 ? args : args.slice(0, end);
}

/**
 * Spells a bare `--verbose` as `--verbose=*`, so that it never takes the
 * next argument as its channels: `ajs dms --verbose build` runs `build`.
 */
function normalizeVerboseArguments(args: string[]): string[] {
  const optionCount = optionArguments(args).length;
  return args.map((arg, index) =>
    index < optionCount && arg === VERBOSE_FLAG
      ? `${VERBOSE_ASSIGNMENT}${ALL_CHANNELS}`
      : arg,
  );
}

/**
 * Hands `-q` and `--verbose=<channels>` given to dms on to the processes it
 * starts, through the variables `ajs` sets for the same flags given before
 * the plugin name: `ANTELOPEJS_QUIET=1` and `ANTELOPEJS_VERBOSE=<channels>`.
 */
function exportOutputFlags(args: string[]): void {
  const options = optionArguments(args);
  if (options.some((arg) => QUIET_FLAGS.includes(arg))) {
    process.env.ANTELOPEJS_QUIET = "1";
  }
  const verbose = options.filter((arg) => arg.startsWith(VERBOSE_ASSIGNMENT));
  if (verbose.length > 0) {
    const channels = verbose[verbose.length - 1].slice(
      VERBOSE_ASSIGNMENT.length,
    );
    process.env.ANTELOPEJS_VERBOSE = channels || ALL_CHANNELS;
  }
}

/** Whether the arguments, global flags aside, are exactly `rest`. */
function isInvocation(args: string[], rest: string[]): boolean {
  const own = ownArguments(args);
  return own.length === rest.length && own.every((arg, i) => arg === rest[i]);
}

/**
 * The name in `help <name>` when it is neither a command nor a topic.
 * Commander would answer it with the whole root help, as an error.
 */
function unknownHelpSubject(
  program: Command,
  args: string[],
): string | undefined {
  const [first, subject, ...rest] = ownArguments(args);
  if (first !== "help" || subject === undefined || rest.length > 0) {
    return undefined;
  }
  const known = [
    ...program.commands.map((command) => command.name()),
    "help",
    ENVIRONMENT_TOPIC,
  ];
  return known.includes(subject) ? undefined : subject;
}

/**
 * The project environment loads before anything reads it: every command
 * option binds to an environment variable that Commander resolves while
 * parsing, the commands are constructed only afterwards, and each child
 * process inherits `process.env` as it stands there.
 *
 * The update lookup starts before the command so it has the whole command to
 * answer in; its registry socket is unref'd, so a short command never waits
 * for it. Its notice is reported last, and only after a success: a failure
 * ends on its own problem.
 *
 * `--no-color` and the verbosity flags are read by the core output module
 * straight from the command line and the environment; they are declared so
 * Commander accepts them after a command name.
 *
 * `--no-update-check` is registered for `--help` only:
 * `stripUpdateCheckFlag` removes it before Commander parses, so it is also
 * accepted after a subcommand name.
 *
 * The commands leave their exit code in `process.exitCode`; exiting right
 * after stops whatever a finished command may leave behind, such as the
 * update lookup.
 */
const runCLI = async () => {
  exitOnBrokenPipe();
  loadProjectEnv();

  const argv = process.argv.slice(2);

  startProcessUpdateCheck({ currentVersion: version, argv });

  const program = new Command()
    .name("ajs dms")
    .version(version, "-v, --version", "Print the version")
    .option("--no-color", "Disable colors (also NO_COLOR=1)")
    .option(
      `${VERBOSE_FLAG} [=channels]`,
      "Show full output and stack traces (also ANTELOPEJS_VERBOSE); any channels turn all of it on",
    )
    .option(
      "-q, --quiet",
      "Print only results, warnings and errors (also ANTELOPEJS_QUIET=1)",
    )
    .option(
      "--no-update-check",
      "Skip the daily update check (also NO_UPDATE_NOTIFIER=1)",
    )
    .addHelpText("before", (context) =>
      describeVersion(version, helpTextWidth(context)),
    )
    .addHelpText("after", (context) =>
      describeHelpFooter(helpTextWidth(context)),
    );

  program.addCommand(cmdDev());
  program.addCommand(cmdBuild());
  program.addCommand(cmdStart());
  program.addCommand(cmdPrepare());
  program.addCommand(cmdWorkspaces());
  program.addCommand(cmdClean());
  program.addCommand(cmdVerifySource());
  program.addCommand(cmdPrepareTypes());
  applyDmsHelp(program);
  formatUsageErrors(program);

  const args = normalizeVerboseArguments(stripUpdateCheckFlag(argv));
  exportOutputFlags(args);
  if (isInvocation(args, [])) {
    program.outputHelp();
    return;
  }
  if (isInvocation(args, ["help", ENVIRONMENT_TOPIC])) {
    getProcessUi().value(formatEnvironmentHelp());
    return;
  }
  const helpSubject = unknownHelpSubject(program, args);
  if (helpSubject !== undefined) {
    program.error(`error: unknown command '${helpSubject}'`, {
      code: "commander.unknownCommand",
    });
  }
  try {
    await program.parseAsync(args, { from: "user" });
  } catch (err) {
    if (!(err instanceof CancelledError)) throw err;
    reportStopped(err);
    process.exitCode = err.exitCode;
    return;
  }
  if (!process.exitCode) await reportAvailableUpdate();
};

void runWithErrorBoundary(runCLI, { verbose: isVerboseRun() }).then(
  exitAfterOutput,
);
