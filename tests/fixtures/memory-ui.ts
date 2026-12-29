import { CliError, createUi, type Ui } from "@antelopejs/core/cli";

export interface MemoryUi {
  ui: Ui;
  stdout(): string;
  stderr(): string;
}

export interface MemoryUiOptions {
  isColored?: boolean;
  isUnicode?: boolean;
  isTerminal?: boolean;
}

export function memoryUi(options: MemoryUiOptions = {}): MemoryUi {
  const { isColored = false, isUnicode = true, isTerminal = false } = options;
  const written = { result: "", feedback: "" };
  const stream = (channel: keyof typeof written) => ({
    isTTY: isTerminal,
    write: (chunk: string) => {
      written[channel] += chunk;
      return true;
    },
  });
  const ui = createUi({
    streams: { result: stream("result"), feedback: stream("feedback") },
    capabilities: {
      hasUnicode: isUnicode,
      colors: { result: isColored, feedback: isColored },
      terminals: { result: isTerminal, feedback: isTerminal },
    },
  });
  return {
    ui,
    stdout: () => written.result,
    stderr: () => written.feedback,
  };
}

/** What the error boundary prints for a `CliError`, without colors. */
export function problemText(error: CliError): string {
  const output = memoryUi();
  output.ui.problem(error.problem);
  return output.stderr();
}
