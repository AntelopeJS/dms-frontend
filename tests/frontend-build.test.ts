import * as assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { normalizePath } from "vite";
import {
  copyStaticTemplates,
  createFrontendModuleRegistry,
  writeFrontendModuleRegistry,
} from "../src/common";
import { sanitizedBuildDeclaration } from "../src/fs-sync";
import { materializeLayers } from "../src/materialize";
import { defineDmsFrontendBuild } from "../templates/vue/frontend-build";
import { autoImportDirectories } from "../templates/vue/frontend-build-loader";
import { temporaryDirectory } from "./fixtures/temporary-directory.mts";
import { readText } from "./helpers/files";
import { isFunction, isObjectLike } from "./helpers/guards";

const BUILD_FILE = "dms.frontend.build.ts";

function writeFixture(root: string, path: string, content: string): void {
  const destination = join(root, path);
  mkdirSync(dirname(destination), { recursive: true });
  writeFileSync(destination, content);
}

function declaring(...directories: string[]) {
  return defineDmsFrontendBuild((build) => {
    build.registerAutoImports(directories);
  });
}

function scanned(root: string, declarations: ReturnType<typeof declaring>[]) {
  const warnings: string[] = [];
  const dirs = autoImportDirectories(
    [{ id: "billing", root }],
    declarations.map((setup) => ({ id: "billing", setup })),
    (message) => warnings.push(message),
  );
  return { dirs, warnings };
}

void describe("Module build declarations", () => {
  const root = temporaryDirectory("dms-build-module-");

  void it("auto-import nothing for a module that declares nothing", () => {
    assert.deepEqual(scanned(root, []), { dirs: [], warnings: [] });
  });

  void it("scan the declared directories, never a module's app/build", () => {
    const { dirs, warnings } = scanned(root, [
      declaring("layers/*/app/composables", "app/utils"),
    ]);
    assert.deepEqual(dirs, [
      {
        glob: `${normalizePath(root)}/layers/*/app/composables/**/*`,
        types: true,
      },
      { glob: `${normalizePath(root)}/app/utils/**/*`, types: true },
      { glob: `!${normalizePath(root)}/**/app/build/**`, types: true },
      { glob: `!${normalizePath(root)}/**/*.d.{ts,mts,cts}`, types: true },
    ]);
    assert.deepEqual(warnings, []);
  });

  void it("ignore a declaration of app/build or outside the module, with a warning", () => {
    const rejected = [
      "layers/*/app/build/composables",
      "./app/build",
      "../other/app/composables",
      "/elsewhere/app/composables",
    ];
    const { dirs, warnings } = scanned(root, [
      declaring(...rejected, "app/types"),
    ]);
    assert.deepEqual(
      dirs.map(({ glob }) => glob),
      [
        `${normalizePath(root)}/app/types/**/*`,
        `!${normalizePath(root)}/**/app/build/**`,
        `!${normalizePath(root)}/**/*.d.{ts,mts,cts}`,
      ],
    );
    assert.equal(warnings.length, rejected.length);
    rejected.forEach((directory, index) => {
      assert.match(warnings[index], /Frontend module billing declares/);
      assert.ok(warnings[index].includes(`"${directory}"`));
    });
    assert.match(warnings[0], /app\/build\/ holds the module's private code/);
    assert.match(warnings[2], /not inside the module/);
  });

  void it("refuse a module under a path the scanner reads as a pattern", () => {
    for (const folder of ["app (copy)", "[app]", "{app}"]) {
      const module = resolve("/work", folder, "shop");
      assert.throws(
        () => scanned(module, [declaring("app/composables")]),
        /Auto-imports cannot be read from .*shop/,
      );
      assert.deepEqual(scanned(module, [declaring()]).dirs, []);
    }
  });

  void it("leave app/build out of what a broader declaration covers", async () => {
    const module = temporaryDirectory("dms-build-scan-");
    writeFixture(
      module,
      "layers/ui/app/composables/usePublic.ts",
      "export function usePublic() {}",
    );
    writeFixture(
      module,
      "layers/ui/app/build/composables/usePrivate.ts",
      "export function usePrivate() {}",
    );
    assert.deepEqual(await scannedNames(module, "layers/*/app"), ["usePublic"]);
  });

  void it("leave declaration files out of a declared directory", async () => {
    const module = temporaryDirectory("dms-build-declarations-");
    for (const extension of ["d.ts", "d.mts", "d.cts"])
      writeFixture(
        module,
        `app/types/shortcuts.${extension}`,
        "export interface Shortcut { key: string }\ndeclare const shortcuts: Shortcut[];\nexport default shortcuts;\n",
      );
    writeFixture(
      module,
      "app/types/order.ts",
      "export interface Order { id: string }\n",
    );
    assert.deepEqual(await scannedNames(module, "app/types"), ["Order"]);
  });
});

async function scannedNames(module: string, directory: string) {
  const { dirs } = scanned(module, [declaring(directory)]);
  const unimport = createRequire(
    require.resolve("unplugin-auto-import/package.json"),
  ).resolve("unimport");
  const unimportModule: unknown = await import(pathToFileURL(unimport).href);
  assert.ok(
    isObjectLike(unimportModule) &&
      "scanDirExports" in unimportModule &&
      isFunction(unimportModule.scanDirExports),
    "unimport exports scanDirExports",
  );
  const { scanDirExports } = unimportModule;

  const exports: unknown = await scanDirExports(dirs, { cwd: module });

  assert.ok(Array.isArray(exports), "the scan lists the exports it found");
  const entries: unknown[] = exports;
  return entries.map((entry) =>
    isObjectLike(entry) && "as" in entry ? entry.as : undefined,
  );
}

function sources() {
  const billing = temporaryDirectory("dms-build-billing-");
  const crm = temporaryDirectory("dms-build-crm-");
  writeFixture(
    billing,
    "package.json",
    '{"name":"@acme/billing-frontend","version":"1.0.0"}',
  );
  writeFixture(
    billing,
    BUILD_FILE,
    [
      'import { defineDmsFrontendBuild } from "#dms/frontend-build";',
      "",
      "export default defineDmsFrontendBuild((build) => {",
      '  build.registerAutoImports(["app/composables", "app/build/types"]);',
      "});",
      "",
    ].join("\n"),
  );
  return [
    {
      path: billing,
      name: "@acme/billing-frontend",
      packageName: "@acme/billing-frontend",
      priority: 2,
    },
    { path: crm, packageName: "@acme/crm-frontend", priority: 1 },
  ];
}

void describe("The generated build declarations loader", () => {
  void it("lists the modules that have a declaration, under their manifest names", () => {
    const workspace = temporaryDirectory("dms-build-workspace-");
    const layers = sources();
    const registry = createFrontendModuleRegistry(workspace, layers);
    assert.deepEqual(
      registry.modules.map(({ name, build }) => ({ name, build })),
      [
        { name: "@acme/billing-frontend", build: BUILD_FILE },
        { name: "@acme/crm-frontend", build: undefined },
      ],
    );

    writeFrontendModuleRegistry(workspace, layers);
    const builds = readText(join(workspace, "frontend-builds.generated.ts"));
    const billingId = registry.modules[0].id;
    assert.match(
      builds,
      new RegExp(
        `import build0 from "\\./frontend-modules/${billingId}/dms\\.frontend\\.build\\.ts";`,
      ),
    );
    assert.match(
      builds,
      new RegExp(`\\{ id: "${billingId}", setup: build0 \\}`),
    );
    assert.doesNotMatch(builds, /build1/);
    assert.deepEqual(
      JSON.parse(readText(join(workspace, "frontend-paths.generated.json")))
        .compilerOptions.paths["#dms/frontend-build"],
      ["./frontend-build.ts"],
    );
  });

  void it("hands each module's manifest name to the application's module loader", () => {
    const workspace = temporaryDirectory("dms-build-workspace-");
    const layers = sources();
    writeFixture(layers[0].path, "dms.frontend.ts", "export default {};");
    writeFrontendModuleRegistry(workspace, layers);
    const loader = readText(join(workspace, "frontend-modules.generated.ts"));
    assert.match(
      loader,
      /\{ id: "[^"]+", name: "@acme\/billing-frontend", module: module0, options: /,
    );
  });

  void it("is what Vite's config loads, resolving the public import, as a config dependency", async () => {
    const workspace = mkdtempSync(resolve(".frontend-build-"));
    try {
      copyStaticTemplates(workspace);
      writeFixture(workspace, "package.json", '{"type":"module"}');
      const layers = sources();
      const registry = createFrontendModuleRegistry(workspace, layers);
      writeFrontendModuleRegistry(workspace, layers);
      materializeLayers(workspace, layers);
      const declaration = join(registry.modules[0].root, BUILD_FILE);
      writeFixture(
        workspace,
        "probe.config.ts",
        [
          'import registry from "./generated-frontend-modules.json";',
          'import { autoImportDirectories } from "./frontend-build-loader";',
          'import { frontendBuilds } from "./frontend-builds.generated";',
          "const warnings: string[] = [];",
          "const dirs = autoImportDirectories(registry.modules, frontendBuilds, (message) => warnings.push(message));",
          "export default { dirs, warnings };",
          "",
        ].join("\n"),
      );
      const { loadConfigFromFile } = await import("vite");

      const loaded = await loadConfigFromFile(
        { command: "build", mode: "production" },
        join(workspace, "probe.config.ts"),
        workspace,
        "silent",
      );

      assert.ok(loaded);
      const root = registry.modules[0].root;
      assert.ok("dirs" in loaded.config);
      assert.deepEqual(loaded.config.dirs, [
        { glob: `${normalizePath(root)}/app/composables/**/*`, types: true },
        { glob: `!${normalizePath(root)}/**/app/build/**`, types: true },
        { glob: `!${normalizePath(root)}/**/*.d.{ts,mts,cts}`, types: true },
      ]);
      const { config } = loaded;
      assert.ok("warnings" in config && Array.isArray(config.warnings));
      assert.equal(config.warnings.length, 1);
      assert.ok(
        loaded.dependencies.some((dependency) =>
          declaration.endsWith(dependency),
        ),
      );
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});

void describe("A module's build declaration in the workspace", () => {
  void it("imports the helper by path, whatever the quotes", () => {
    assert.equal(
      sanitizedBuildDeclaration(
        'import { a } from \'#dms/frontend-build\';\nimport { b } from "#dms/frontend-build";\nimport c from "#dms/frontend-module";\n',
      ),
      'import { a } from \'../../frontend-build.ts\';\nimport { b } from "../../frontend-build.ts";\nimport c from "#dms/frontend-module";\n',
    );
  });
});
