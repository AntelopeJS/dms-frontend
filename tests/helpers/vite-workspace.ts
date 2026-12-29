import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  copyStaticTemplates,
  materializeLayers,
  writeFrontendModuleRegistry,
  writeProjectRoot,
} from "../../src/materialize";
import { temporaryDirectory } from "../fixtures/temporary-directory.mts";

export function writeNuxtUiStub(workspace: string): void {
  const nuxtUi = join(workspace, "node_modules", "@nuxt", "ui");
  mkdirSync(nuxtUi, { recursive: true });
  writeFileSync(
    join(nuxtUi, "package.json"),
    JSON.stringify({
      name: "@nuxt/ui",
      type: "module",
      exports: { "./vite": "./vite.mjs" },
    }),
  );
  writeFileSync(
    join(nuxtUi, "vite.mjs"),
    "export default () => ({ name: 'fixture-nuxt-ui' });\n",
  );
}

export function prepareProbeWorkspace(
  workspace: string,
  probe: string,
  projectDir: string,
): void {
  const module = temporaryDirectory("dms-vite-plugins-module-");
  const layers = [
    {
      path: module,
      name: "@acme/billing-frontend",
      packageName: "@acme/billing-frontend",
      priority: 1,
    },
  ];
  writeFileSync(
    join(module, "package.json"),
    '{"name":"@acme/billing-frontend","version":"1.0.0"}',
  );
  writeFileSync(
    join(module, "dms.frontend.build.ts"),
    [
      'import { defineDmsFrontendBuild } from "#dms/frontend-build";',
      "export default defineDmsFrontendBuild((build) => {",
      `  build.registerVitePlugins(({ projectRoot }) => { Reflect.get(globalThis, "${probe}").push(\`root:\${projectRoot}\`); return [{ name: "probe", enforce: "pre", resolveId(id: string) { Reflect.get(globalThis, "${probe}").push(id); return null; } }]; });`,
      "});",
      "",
    ].join("\n"),
  );
  copyStaticTemplates(workspace);
  writeFileSync(join(workspace, "package.json"), '{"type":"module"}');
  writeFrontendModuleRegistry(workspace, layers);
  materializeLayers(workspace, layers);
  writeProjectRoot(workspace, projectDir);
}
