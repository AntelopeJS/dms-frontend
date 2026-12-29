import { existsSync } from "node:fs";
import { totalmem } from "node:os";
import { relative } from "node:path";
import {
  type CliProblem,
  detectCapabilities,
  getProcessTasks,
  getProcessUi,
  pluralize,
  processCapabilityContext,
  SYMBOL_SETS,
  type Ui,
} from "@antelopejs/core/cli";
import { getLayerSafeName, getLayerWorkspacePath } from "./layers";
import { formatSize, showPath, showWorkspace } from "./output";
import type { ResolvedLayer } from "./workspace";

const ESC = "\u001b";
const ANSI_SEQUENCE = new RegExp(`${ESC}\\[[0-9;?]*[ -/]*[@-~]`, "g");
const LINE_BREAK = /\r?\n/;
const STACK_FRAME = /^\s+at\s/;
/** Node's deprecation notice for the tool itself, never the cause of a failure. */
const NODE_DEPRECATION_LINES = [
  /^\(node:\d+\) \[DEP\d+\]/,
  /^\(Use `node --trace-/,
];
const GUTTER_BARS = { unicode: "│", ascii: "|" };

/** Lines a framed child keeps in memory: enough for any failure report. */
const KEPT_OUTPUT_LINES = 200;

/** Lines of output a failure report replays. */
const FAILURE_TAIL_LINES = 15;

export const VERBOSE_OUTPUT_HINT = "Run with --verbose for the full output.";

export function stripAnsi(text: string): string {
  return text.replace(ANSI_SEQUENCE, "");
}

/** Cuts a stream into lines, whatever the chunk boundaries. */
export class LineSplitter {
  private pending = "";

  constructor(private readonly onLine: (line: string) => void) {}

  push(chunk: string): void {
    const lines = `${this.pending}${chunk}`.split(LINE_BREAK);
    this.pending = lines.pop() ?? "";
    lines.forEach((line) => this.onLine(line));
  }

  /** Emits the last line when the stream ended without a newline. */
  flush(): void {
    if (this.pending !== "") this.onLine(this.pending);
    this.pending = "";
  }
}

/** The last lines of a child's output, older ones dropped. */
export class OutputTail {
  private readonly kept: string[] = [];

  constructor(private readonly capacity: number = KEPT_OUTPUT_LINES) {}

  push(line: string): void {
    this.kept.push(line);
    if (this.kept.length > this.capacity) this.kept.shift();
  }

  lines(): string[] {
    return [...this.kept];
  }
}

/**
 * The lines a failure report replays: the last non-blank ones, without Node's
 * deprecation notices, nor the stack frames of a crashed tool unless the run
 * is verbose.
 */
export function failureTail(
  lines: string[],
  count: number = FAILURE_TAIL_LINES,
  keepStack = false,
): string[] {
  const shown = lines
    .map((line) => stripAnsi(line).trimEnd())
    .filter((line) => line.trim() !== "")
    .filter(
      (line) => !NODE_DEPRECATION_LINES.some((notice) => notice.test(line)),
    )
    .filter((line) => keepStack || !STACK_FRAME.test(line));
  return shown.slice(Math.max(0, shown.length - count));
}

export interface ChildFailure {
  /** What failed, as the user reads it: `Dependency install failed`. */
  title: string;
  /** The command as the user would type it: `pnpm install`. */
  command: string;
  code: number;
  lines: string[];
  /** The output was streamed as it came, so it is not replayed. */
  isVerbose: boolean;
}

/** A child ended by SIGKILL, which is how the kernel frees memory. */
const KILLED_EXIT_CODE = 137;
/** A Node.js child that aborted, as it does when its heap is full. */
const ABORTED_EXIT_CODE = 134;
const HEAP_FULL_LINE = /JavaScript heap out of memory/;

/** The memory the process may use: the machine's, or a container's lower limit. */
function availableMemory(): number {
  return Math.min(process.constrainedMemory() || Infinity, totalmem());
}

/** Why a child ran out of memory, when that is what ended it. */
function outOfMemory(failure: ChildFailure): CliProblem | undefined {
  const { title, command, code, lines } = failure;
  if (code === KILLED_EXIT_CODE)
    return {
      title,
      reason: `${command} was killed (exit code ${code}), most likely because the machine ran out of memory: it has ${formatSize(availableMemory())}.`,
      fixes: ["Free memory, or run the command on a machine with more of it"],
    };
  if (code === ABORTED_EXIT_CODE && lines.some((l) => HEAP_FULL_LINE.test(l)))
    return {
      title,
      reason: `${command} ran out of JavaScript heap (exit code ${code}).`,
      fixes: [
        "Give it a larger heap, such as NODE_OPTIONS=--max-old-space-size=8192",
      ],
    };
  return undefined;
}

/**
 * A child that exited non-zero: its exit code, then the end of its output, or
 * that it ran out of memory.
 */
export function describeChildFailure(failure: ChildFailure): CliProblem {
  const { title, command, code, lines, isVerbose } = failure;
  const memory = outOfMemory(failure);
  if (memory) return memory;
  if (isVerbose) {
    return {
      title,
      reason: `${command} exited with code ${code}; its output is above.`,
    };
  }
  return {
    title,
    reason: `${command} exited with code ${code}.`,
    details: [...failureTail(lines), VERBOSE_OUTPUT_HINT],
  };
}

export type PathMapper = (line: string) => string;

export interface PathMapperOptions {
  /** How a layer source directory is shown; relative to the cwd by default. */
  showSource?: (path: string) => string;
  /** How the workspace directory itself is shown. */
  shownWorkspace?: string;
  /**
   * The directory the command runs from, the cwd by default. A path relative
   * to the workspace that goes through it, such as one `vue-tsc` prints for a
   * file of `verify-source --include`, is shown from it.
   */
  projectDir?: string;
  platform?: NodeJS.Platform;
}

interface PathRule {
  pattern: RegExp;
  shown: string;
}

/** Not followed by more of the same file name. */
const PATH_END = "(?![\\w.@-])";
/**
 * Not preceded by more of a path, for workspace-relative paths. A color
 * sequence may come right before one, as in `vue-tsc --pretty` output.
 */
const RELATIVE_START = `(?:(?<=${ESC}\\[[0-9;]*m)|(?<![\\w.@/\\\\-]))`;
const LAYERS_SUBDIR = "frontend-modules";

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Matches a path written with either separator. */
function pathPattern(path: string): string {
  return path
    .split(/[\\/]/)
    .map((segment) => escapeRegExp(segment))
    .join("[\\\\/]");
}

/** Whether a layer's source directory is on this disk, so paths can name it. */
function hasLocalSource(layer: ResolvedLayer): boolean {
  return !!layer.sourcePath && existsSync(layer.sourcePath);
}

/**
 * Where a materialized layer came from, as the user reads it: its source
 * directory when it is on this disk, its package name otherwise (a build from
 * a downloaded archive).
 */
function shownSource(
  layer: ResolvedLayer,
  showSource: (path: string) => string,
): string {
  if (hasLocalSource(layer)) return showSource(layer.sourcePath ?? "");
  return layer.packageName ?? getLayerSafeName(layer);
}

/**
 * Names a file the path mapper showed under a layer's package name, its
 * source not on this disk (a build whose backend served no source paths):
 * inside the package rather than as a path, which it is not.
 * `template-dms-demo-frontend-vue/app/Callout.vue:10:50` becomes
 * `app/Callout.vue:10:50 in template-dms-demo-frontend-vue`.
 */
export function createFileNamer(
  layers: ResolvedLayer[],
): (file: string) => string {
  const packages = layers
    .filter((layer) => layer.packageName && !hasLocalSource(layer))
    .map((layer) => shownSource(layer, showPath));
  return (file) => {
    const owner = packages.find((name) =>
      ["/", "\\"].some((separator) => file.startsWith(`${name}${separator}`)),
    );
    if (!owner) return file;
    return `${file.slice(owner.length + 1)} in ${owner}`;
  };
}

/**
 * Rewrites every path into the generated workspace so it names the file the
 * user edits: `<workspace>/frontend-modules/<layer>/app/Callout.vue` becomes
 * `frontend-vue/app/Callout.vue`, and any other workspace path is shortened
 * to the workspace as `showWorkspace` prints it.
 */
export function createPathMapper(
  workspaceDir: string,
  layers: ResolvedLayer[],
  options: PathMapperOptions = {},
): PathMapper {
  const {
    showSource = showPath,
    shownWorkspace = showWorkspace(workspaceDir),
    platform = process.platform,
    projectDir = process.cwd(),
  } = options;
  const flags = platform === "win32" ? "gi" : "g";
  const layerRules = layers
    .filter((layer) => layer.packageName)
    .flatMap((layer) => {
      const shown = shownSource(layer, showSource);
      const copy = pathPattern(getLayerWorkspacePath(workspaceDir, layer));
      const relative = `${RELATIVE_START}${pathPattern(`${LAYERS_SUBDIR}/${getLayerSafeName(layer)}`)}`;
      return [copy, relative].map((pattern) => ({
        pattern: new RegExp(`${pattern}${PATH_END}`, flags),
        shown,
      }));
    });
  const toProject = relative(workspaceDir, projectDir);
  const namesProject = /[^./\\]/.test(toProject);
  const projectRules = namesProject
    ? [
        {
          pattern: new RegExp(
            `${RELATIVE_START}${pathPattern(toProject)}${PATH_END}`,
            flags,
          ),
          shown: showSource(projectDir),
        },
      ]
    : [];
  const rules: PathRule[] = [
    ...layerRules,
    ...projectRules,
    {
      pattern: new RegExp(`${pathPattern(workspaceDir)}${PATH_END}`, flags),
      shown: shownWorkspace,
    },
  ];
  return (line) =>
    rules.reduce(
      (mapped, { pattern, shown }) => mapped.replace(pattern, () => shown),
      line,
    );
}

function hasFeedbackColor(): boolean {
  return detectCapabilities(processCapabilityContext()).colors.feedback;
}

/**
 * Writes one line of a child's output above the running tasks, behind a dim
 * gutter naming the child: `pnpm │ Progress: resolved 12, …`.
 */
export function writeChildLine(
  name: string,
  line: string,
  ui: Ui = getProcessUi(),
): void {
  const isUnicode = ui.symbols === SYMBOL_SETS.unicode;
  const bar = isUnicode ? GUTTER_BARS.unicode : GUTTER_BARS.ascii;
  const text = hasFeedbackColor() ? line : stripAnsi(line);
  getProcessTasks().write(
    process.stderr,
    `${ui.palette().dim(`${name} ${bar}`)} ${text}\n`,
  );
}

const PROGRESS_LINE =
  /^Progress: resolved (\d+), reused \d+, downloaded \d+, added (\d+)/;
const PACKAGES_LINE = /^Packages: \+(\d+)/;
const UP_TO_DATE_LINE = /^Already up to date/;

/**
 * Follows `pnpm install --reporter=append-only` through its output: the
 * counts its progress lines carry while it runs, and what it did once done.
 */
export class InstallProgress {
  private resolved?: number;
  private added?: number;
  private installed?: number;
  private isUpToDate = false;

  /** Reads one line of output; true when the running label changed. */
  read(line: string): boolean {
    const progress = PROGRESS_LINE.exec(line);
    if (progress) {
      this.resolved = Number(progress[1]);
      this.added = Number(progress[2]);
      return true;
    }
    const packages = PACKAGES_LINE.exec(line);
    if (packages) this.installed = Number(packages[1]);
    if (UP_TO_DATE_LINE.test(line)) this.isUpToDate = true;
    return false;
  }

  get label(): string {
    if (this.resolved === undefined) return "Installing dependencies";
    return [
      "Installing dependencies",
      `${this.resolved} resolved, ${this.added ?? 0} added`,
    ].join(getProcessUi().symbols.separator);
  }

  get doneLabel(): string {
    if (this.installed !== undefined)
      return `Installed ${pluralize(this.installed, "package")}`;
    if (this.isUpToDate) return "Dependencies up to date";
    return "Installed the dependencies";
  }
}
