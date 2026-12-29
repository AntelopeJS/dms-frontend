/**
 * Writes the type-check configuration and auto-import declarations of
 * unpublished frontend packages to a directory that outlives the run.
 * Started by `ajs dms prepare-types`, it sends its result over IPC for the
 * CLI to report.
 *
 * @packageDocumentation
 */
import { getProcessTasks, pluralize } from "@antelopejs/core/cli";
import { assertLayersSupportRenderer } from "./common";
import { writeHeader } from "./output";
import {
  assertOutsideSources,
  outputDirectory,
  PREPARE_TYPES_OUT_VARIABLE,
  publishStaging,
  resetStaging,
  runInputs,
  writeRelocatedTypes,
} from "./prepare-types-output";
import { emitVueDeclarations } from "./prepare-types-declarations";
import { layerTable } from "./prepare-types-relocate";
import {
  type PreparationResult,
  reportPreparation,
} from "./prepare-types-result";
import { startSourceRunner } from "./source-runner";
import { prepareSourceWorkspace } from "./verify-source-build";
import { readSourceOptions, readSources } from "./verify-source-sources";

async function prepareTypes(): Promise<PreparationResult> {
  const options = readSourceOptions();
  const out = outputDirectory(process.env[PREPARE_TYPES_OUT_VARIABLE] ?? "");
  const { layers } = readSources(options);
  writeHeader("prepare-types", [pluralize(layers.length, "module")]);
  assertLayersSupportRenderer(layers);
  assertOutsideSources(out, runInputs(layers, options.localPackages));
  const staging = resetStaging(out);
  const context = await prepareSourceWorkspace(staging, layers, options);
  const tasks = getProcessTasks();
  const writeTsconfig = await tasks.run(
    "Pointing the types at the sources",
    async () => writeRelocatedTypes(staging, layers),
    { done: "Pointed the types at the sources" },
  );
  await tasks.run(
    "Declaring the .vue files",
    async () => emitVueDeclarations(context, layers, writeTsconfig, out),
    {
      done: (isReused) =>
        isReused
          ? "Kept the declarations of the .vue files, unchanged"
          : "Declared the .vue files",
    },
  );
  await publishStaging(staging, out);
  return {
    ok: true,
    modules: layers.length,
    out,
    sources: layerTable(out, layers).map(({ source }) => source),
  };
}

startSourceRunner(prepareTypes, reportPreparation);
