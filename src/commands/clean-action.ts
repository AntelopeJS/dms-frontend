import { existsSync, rmSync } from "node:fs";
import { createPrompter, getProcessUi, pluralize } from "@antelopejs/core/cli";
import {
  directorySize,
  getWorkspaceDir,
  writtenUrl,
  parseBackendUrl,
  UsageError,
} from "../common";
import {
  feedbackColumns,
  formatSize,
  isTerminalFeedback,
  showWorkspace,
  workspaceId,
  wrapAfter,
  writeFeedback,
  writeInfo,
} from "../output";
import {
  describeKey,
  readWorkspaceRecords,
  reportSkipped,
  type WorkspaceRecord,
} from "./workspaces-action";

export interface CleanOptions {
  backendUrl?: string;
  all?: boolean;
  yes?: boolean;
}

const CLEAN_ALL_COMMAND = "ajs dms clean --all";
const YES_FLAG = "--yes";
const COLUMN_GAP = "  ";
const ROW_INDENT = "  ";

/**
 * One line per workspace, columns aligned: its id, its backend and what it
 * is keyed on. A line too long for `columns` continues under the backend.
 */
export function describeWorkspaces(
  records: WorkspaceRecord[],
  isTerminal: boolean,
  columns?: number,
): string[] {
  const rows = records.map((record) => [
    workspaceId(record.dir, isTerminal),
    writtenUrl(record.backendUrl),
    describeKey(record),
  ]);
  const widths = rows[0].map((_, column) =>
    Math.max(...rows.map((row) => row[column].length)),
  );
  return rows.flatMap(([id, ...rest]) =>
    wrapAfter(
      `${id.padEnd(widths[0])}${COLUMN_GAP}`,
      rest
        .map((cell, column) => cell.padEnd(widths[column + 1]))
        .join(COLUMN_GAP)
        .trimEnd(),
      columns,
    ).map((line) => line.trimEnd()),
  );
}

/**
 * Writes the lines of {@link describeWorkspaces} indented under the line
 * that announces them, wrapped to the terminal.
 */
function writeWorkspaces(
  records: WorkspaceRecord[],
  isTerminal: boolean,
  write: (line: string) => void,
  paint: (line: string) => string = (line) => line,
): void {
  const columns = feedbackColumns();
  const width = columns === undefined ? undefined : columns - ROW_INDENT.length;
  for (const line of describeWorkspaces(records, isTerminal, width)) {
    write(`${ROW_INDENT}${paint(line)}`);
  }
}

/**
 * Asks before `--all` removes anything, after listing what it removes. Without
 * a terminal to ask on, only `--yes` lets it proceed.
 */
async function confirmCleanAll(
  records: WorkspaceRecord[],
  totalBytes: number,
  options: CleanOptions,
): Promise<boolean> {
  const prompter = createPrompter({ command: CLEAN_ALL_COMMAND });
  if (!options.yes && prompter.isInteractive) {
    writeFeedback(
      `Remove ${pluralize(records.length, "workspace")} (${formatSize(totalBytes)})?`,
    );
    writeWorkspaces(records, true, writeFeedback);
  }
  return prompter.confirm({
    message: "Continue?",
    flag: YES_FLAG,
    answer: options.yes || undefined,
    defaultAnswer: false,
  });
}

async function cleanAll(options: CleanOptions): Promise<void> {
  const ui = getProcessUi();
  const { records, skipped } = readWorkspaceRecords();
  if (records.length === 0) {
    ui.message("info", "No workspaces found");
    reportSkipped(ui, skipped);
    return;
  }

  const totalBytes = records.reduce((sum, record) => sum + record.sizeBytes, 0);
  if (!(await confirmCleanAll(records, totalBytes, options))) {
    ui.message("skip", "Nothing removed");
    return;
  }

  for (const record of records) {
    rmSync(record.dir, { recursive: true, force: true });
  }
  ui.message(
    "success",
    [
      `Removed ${pluralize(records.length, "workspace")}`,
      `freed ${formatSize(totalBytes)}`,
    ].join(ui.symbols.separator),
  );
  if (options.yes) {
    writeWorkspaces(records, isTerminalFeedback(), writeInfo, ui.palette().dim);
  }
  reportSkipped(ui, skipped);
}

export async function runClean(options: CleanOptions): Promise<void> {
  const ui = getProcessUi();
  if (options.all) {
    await cleanAll(options);
    return;
  }

  if (!options.backendUrl) {
    throw new UsageError({
      title: "Nothing to clean: pass -b <url> or --all",
      reason:
        "clean never uses DMS_API_BASE_URL from the environment or ./.env.",
      fixes: [
        "Remove the workspace dev -b and prepare use for a URL: ajs dms clean -b <url>",
        "Remove every workspace, including those dev created without -b: ajs dms clean --all",
        "List the workspaces: ajs dms workspaces",
      ],
    });
  }
  const backendUrl = parseBackendUrl(options.backendUrl);
  const workspaceDir = getWorkspaceDir(backendUrl);

  if (!existsSync(workspaceDir)) {
    ui.message(
      "info",
      `No workspace for ${writtenUrl(backendUrl)}: nothing to clean`,
    );
    return;
  }

  const freedBytes = directorySize(workspaceDir);
  rmSync(workspaceDir, { recursive: true, force: true });
  ui.message(
    "success",
    [
      `Removed workspace ${showWorkspace(workspaceDir)}`,
      writtenUrl(backendUrl),
      `freed ${formatSize(freedBytes)}`,
    ].join(ui.symbols.separator),
  );
}
