/**
 * Builds and type-checks unpublished frontend packages in a temporary
 * workspace, one task per check. Started by `ajs dms verify-source`, it
 * sends its result over IPC for the CLI to report; run on its own (`pnpm
 * test:real-source`), it reports the result itself.
 *
 * @packageDocumentation
 */
import { getProcessTasks, pluralize, getProcessUi } from "@antelopejs/core/cli";
import { assertLayersSupportRenderer } from "./common";
import { writeHeader } from "./output";
import { startSourceRunner } from "./source-runner";
import { createTemporaryWorkspace } from "./temporary-workspace";
import { checkClientBundle } from "./verify-source-client-bundle";
import {
  checkEmailContracts,
  checkServerModulesBundle,
} from "./verify-source-node-bundles";
import {
  buildAndTypeCheck,
  prepareSourceWorkspace,
  snapshotTypeDeclarations,
  writeIncludedFilesConfig,
} from "./verify-source-build";
import {
  reportVerification,
  type VerificationResult,
} from "./verify-source-result";
import {
  readSourceOptions,
  readSources,
  readIncludedFiles,
} from "./verify-source-sources";

/**
 * The renderer range is asserted before the first task, so its notice does
 * not land inside one.
 */
async function verifySources(): Promise<VerificationResult> {
  const options = readSourceOptions();
  const { layers, coreLayer } = readSources(options);
  writeHeader("verify-source", [pluralize(layers.length, "module")]);
  getProcessUi().message("info", `Verifying against ${coreLayer}`);
  assertLayersSupportRenderer(layers);
  const workspace = createTemporaryWorkspace(
    "dms-frontend-real-source-",
    options.projectDir,
  );
  const context = await prepareSourceWorkspace(workspace, layers, options);
  const tasks = getProcessTasks();
  snapshotTypeDeclarations(workspace);
  const included = readIncludedFiles();
  if (included) await writeIncludedFilesConfig(workspace, included);
  await buildAndTypeCheck(context, included !== undefined);
  await tasks.run(
    "Checking the client bundle",
    async () => checkClientBundle(workspace),
    { done: "Client bundle checked", failed: "Client bundle check failed" },
  );
  await tasks.run(
    "Checking the e-mail contracts",
    async () => checkEmailContracts(workspace),
    { done: (line) => line, failed: "E-mail contracts failed" },
  );
  await tasks.run(
    "Checking the server modules",
    async () => checkServerModulesBundle(workspace),
    { done: (line) => line, failed: "Server modules check failed" },
  );
  return { ok: true, modules: layers.length };
}

startSourceRunner(verifySources, reportVerification);
