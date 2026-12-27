/**
 * Builds and type-checks unpublished frontend packages in a temporary
 * workspace, one task per check. Started by `ajs dms verify-source`, it
 * sends its result over IPC for the CLI to report; run on its own (`pnpm
 * test:real-source`), it reports the result itself.
 *
 * @packageDocumentation
 */
import {
  getProcessTasks,
  isVerboseRun,
  pluralize,
  getProcessUi,
} from "@antelopejs/core/cli";
import { createPathMapper } from "./child-output";
import { assertLayersSupportRenderer, installDeps } from "./common";
import { writeHeader } from "./output";
import { startSourceRunner } from "./source-runner";
import { createTemporaryWorkspace } from "./temporary-workspace";
import { materializeWorkspace } from "./verify-source-workspace";
import { checkClientBundle } from "./verify-source-client-bundle";
import {
  checkEmailContracts,
  checkServerModulesBundle,
} from "./verify-source-node-bundles";
import {
  buildAndTypeCheck,
  generateTypeDeclarations,
  snapshotTypeDeclarations,
  type VerificationContext,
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
import {
  VITE_LOG_LEVEL_VARIABLE,
  viteLogLevel,
  ViteWarnings,
} from "./vite-output";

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
  const isVerbose = isVerboseRun();
  const context: VerificationContext = {
    workspace,
    isVerbose,
    mapLine: createPathMapper(workspace, layers),
    warnings: new ViteWarnings(),
    env: { ...process.env, [VITE_LOG_LEVEL_VARIABLE]: viteLogLevel(isVerbose) },
  };
  const tasks = getProcessTasks();
  await tasks.run(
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
