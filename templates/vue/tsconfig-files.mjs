/**
 * Prints, as JSON, the tsconfig named by the first argument, read the way
 * TypeScript reads it: `files`, the absolute path of every file it includes,
 * `.vue` files among them, and its `types` and `typeRoots`, if it sets them.
 *
 * @packageDocumentation
 */
import ts from "typescript";

const VUE_EXTENSION = {
  extension: ".vue",
  isMixedContent: true,
  scriptKind: ts.ScriptKind.Deferred,
};

const config = ts.getParsedCommandLineOfConfigFile(
  process.argv[2] ?? "",
  undefined,
  {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
      throw new Error(
        ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
      );
    },
  },
  undefined,
  undefined,
  [VUE_EXTENSION],
);
process.stdout.write(
  JSON.stringify({
    files: config?.fileNames ?? [],
    types: config?.options.types,
    typeRoots: config?.options.typeRoots,
  }),
);
