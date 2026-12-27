import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import {
  createFrontendModuleRegistry,
  getLayerWorkspacePath,
  installDeps,
  materializeLayers,
  needsInstall,
  saveDepsHash,
  type ResolvedLayer,
} from "../src/common";
import { temporaryDirectory } from "./fixtures/temporary-directory.mts";
import { listNames } from "./helpers/files";

const WORKSPACES_INSIDE_THE_LAYER = [
  [".cache", "dms-frontend", "workspace"],
  ["playground", ".cache", "dms-frontend", "workspace"],
  ["tmp", "workspace"],
  ["playground", "..b", ".cache", "dms-frontend", "workspace"],
];

void describe("materializeLayers when the workspace and a layer nest", () => {
  for (const segments of WORKSPACES_INSIDE_THE_LAYER) {
    void it(`copies the layer but not the workspace at ${segments.join("/")}`, () => {
      const root = mkdtempSync(join(tmpdir(), "materialize-nested-"));
      try {
        const layer: ResolvedLayer = {
          path: join(root, "module"),
          packageName: "@fixture/module",
          priority: 10,
        };
        mkdirSync(join(layer.path, "app"), { recursive: true });
        mkdirSync(join(layer.path, "playground"), { recursive: true });
        writeFileSync(
          join(layer.path, "package.json"),
          JSON.stringify({ name: layer.packageName }),
        );
        writeFileSync(join(layer.path, "app", "page.vue"), "<template />\n");
        writeFileSync(join(layer.path, "playground", "notes.md"), "notes\n");
        const workspace = join(layer.path, ...segments);
        mkdirSync(workspace, { recursive: true });

        materializeLayers(workspace, [layer]);

        const copy = getLayerWorkspacePath(workspace, layer);
        assert.ok(existsSync(join(copy, "app", "page.vue")), "app is copied");
        assert.ok(
          existsSync(join(copy, "playground", "notes.md")),
          "the workspace's siblings are copied",
        );
        assert.equal(existsSync(join(copy, ...segments)), false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  void it("copies the layer without the files that hold its developer's secrets", () => {
    const root = temporaryDirectory("materialize-secrets-");
    const path = join(root, "module");
    writePackage(path, { name: "@fixture/module" });
    const layer = { path, packageName: "@fixture/module", priority: 10 };
    const secret = [".env", ".env.local", ".env.production", ".npmrc"];
    const copied = [".env.example", "environment.ts", "npmrc.md"];
    mkdirSync(join(path, "nested"));
    for (const name of [...secret, ...copied])
      for (const directory of [path, join(path, "nested")])
        writeFileSync(join(directory, name), "TOKEN=1\n");
    const workspace = join(root, "workspace");
    mkdirSync(workspace);

    materializeLayers(workspace, [layer]);

    const copy = getLayerWorkspacePath(workspace, layer);
    assert.deepEqual(listNames(join(copy, "nested")).sort(), copied);
    assert.deepEqual(
      listNames(copy).sort(),
      [...copied, "nested", "package.json"].sort(),
    );
  });

  void it("copies the layer but no directory a run of prepare-types wrote or is writing in it", () => {
    const root = temporaryDirectory("materialize-types-");
    const path = join(root, "module");
    writePackage(path, { name: "@fixture/module" });
    const layer = { path, packageName: "@fixture/module", priority: 10 };
    mkdirSync(join(path, "types"));
    writeFileSync(join(path, "types", "dms-types.json"), "{}\n");
    mkdirSync(join(path, "types.next.1"));
    mkdirSync(join(path, "types.previous.1"));
    const workspace = join(root, "workspace");
    mkdirSync(workspace);

    materializeLayers(workspace, [layer]);

    assert.deepEqual(listNames(getLayerWorkspacePath(workspace, layer)), [
      "package.json",
    ]);
  });

  void it("copies a layer that lies inside the workspace", () => {
    const workspace = mkdtempSync(join(tmpdir(), "materialize-outer-"));
    try {
      const layer: ResolvedLayer = {
        path: join(workspace, "sources", "module"),
        packageName: "@fixture/module",
        priority: 10,
      };
      mkdirSync(join(layer.path, "app"), { recursive: true });
      writeFileSync(
        join(layer.path, "package.json"),
        JSON.stringify({ name: layer.packageName }),
      );
      writeFileSync(join(layer.path, "app", "page.vue"), "<template />\n");

      materializeLayers(workspace, [layer]);

      const copy = getLayerWorkspacePath(workspace, layer);
      assert.ok(existsSync(join(copy, "app", "page.vue")), "app is copied");
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});

void describe("what materializeLayers copies", () => {
  void it("copies the layer without its broken links", () => {
    const root = temporaryDirectory("materialize-broken-link-");
    const path = writePackage(join(root, "module"), {
      name: "@fixture/module",
    });
    symlinkSync("someone@host.1:2", join(path, ".#page.vue"));
    const workspace = join(root, "workspace");
    mkdirSync(workspace);
    const layer = { path, packageName: "@fixture/module", priority: 10 };

    materializeLayers(workspace, [layer]);

    assert.deepEqual(listNames(getLayerWorkspacePath(workspace, layer)), [
      "package.json",
    ]);
  });

  void it("refuses a layer whose package.json has no name", () => {
    const root = temporaryDirectory("materialize-unnamed-");
    const path = join(root, "module");
    mkdirSync(path);
    writeFileSync(join(path, "package.json"), "{}\n");

    assert.throws(
      () => materializeLayers(join(root, "workspace"), [{ path }]),
      /No name in the package\.json of .*module/,
    );
  });

  void it("registers a module whose package name holds a dot", () => {
    const root = temporaryDirectory("materialize-dotted-");
    const packageName = "@fixture/billing.io";
    const path = writePackage(join(root, "module"), { name: packageName });
    const register = (name: string) =>
      createFrontendModuleRegistry(join(root, "workspace"), [
        { path, packageName: name },
      ]).modules.map((module) => module.id);

    assert.deepEqual(register(packageName), ["fixture__billing.io"]);
    assert.throws(() => register(".."), /Invalid or duplicate/);
  });

  void it("copies the folders that share only their case with a build folder", () => {
    const root = temporaryDirectory("materialize-case-");
    const path = writePackage(join(root, "module"), {
      name: "@fixture/module",
    });
    for (const name of ["Coverage", "DIST"]) {
      mkdirSync(join(path, "app", name), { recursive: true });
      writeFileSync(join(path, "app", name, "Map.vue"), "<template />\n");
    }
    for (const name of [".ENV", ".NpmRc"])
      writeFileSync(join(path, "app", name), "TOKEN=1\n");
    const workspace = join(root, "workspace");
    mkdirSync(workspace);
    const layer = { path, packageName: "@fixture/module", priority: 10 };

    materializeLayers(workspace, [layer]);

    const copy = getLayerWorkspacePath(workspace, layer);
    assert.deepEqual(listNames(join(copy, "app")).sort(), ["Coverage", "DIST"]);
  });
});

void describe("materializeLayers with a workspace: dependency", () => {
  void it("installs a module whose workspace: dependency resolves from its source checkout", async () => {
    const root = temporaryDirectory("materialize-workspace-dep-");
    const design = writePackage(join(root, "packages", "design"), {
      name: "@fixture/design",
      version: "1.0.0",
    });
    const layer = writeModule(join(root, "packages", "module"));
    linkPackage(design, join(layer.path, "node_modules", "@fixture", "design"));
    const workspace = writeWorkspace(join(root, "workspace"));

    materializeLayers(workspace, [layer]);
    await installDeps(workspace);

    assert.equal(installedDesign(workspace, layer), design);
  });

  void it("installs a module reached through a link whose dependency sits beside its real folder", async () => {
    const root = temporaryDirectory("materialize-installed-dep-");
    const store = join(root, "node_modules", ".pnpm", "module", "node_modules");
    const design = writePackage(join(store, "@fixture", "design"), {
      name: "@fixture/design",
      version: "1.0.0",
    });
    const real = writeModule(join(store, "@fixture", "module"));
    const layer = {
      ...real,
      path: join(root, "node_modules", "@fixture", "module"),
    };
    linkPackage(real.path, layer.path);
    const workspace = writeWorkspace(join(root, "workspace"));

    materializeLayers(workspace, [layer]);
    await installDeps(workspace);

    assert.equal(installedDesign(workspace, layer), design);
  });

  void it("installs again once the package a workspace: dependency resolves to moves", () => {
    const root = temporaryDirectory("materialize-moved-dep-");
    const first = writePackage(join(root, "store", "design-1"), {
      name: "@fixture/design",
      version: "1.0.0",
    });
    const layer = writeModule(join(root, "packages", "module"));
    const link = join(layer.path, "node_modules", "@fixture", "design");
    linkPackage(first, link);
    const workspace = writeWorkspace(join(root, "workspace"));
    mkdirSync(join(workspace, "node_modules"));
    materializeLayers(workspace, [layer]);
    mkdirSync(join(getLayerWorkspacePath(workspace, layer), "node_modules"));
    saveDepsHash(workspace, [layer.path]);
    const second = writePackage(join(root, "store", "design-2"), {
      name: "@fixture/design",
      version: "1.0.0",
    });
    rmSync(link);
    linkPackage(second, link);

    materializeLayers(workspace, [layer]);

    assert.equal(needsInstall(workspace, [layer.path], false), true);
  });

  void it("keeps the workspace: dependency installed when the workspace is set up again", async () => {
    const root = temporaryDirectory("materialize-restart-dep-");
    const design = writePackage(join(root, "packages", "design"), {
      name: "@fixture/design",
      version: "1.0.0",
    });
    const layer = writeModule(join(root, "packages", "module"));
    linkPackage(design, join(layer.path, "node_modules", "@fixture", "design"));
    const workspace = writeWorkspace(join(root, "workspace"));
    materializeLayers(workspace, [layer]);
    await installDeps(workspace);
    saveDepsHash(workspace, [layer.path]);

    materializeLayers(workspace, [layer]);

    assert.equal(needsInstall(workspace, [layer.path], false), false);
    assert.equal(installedDesign(workspace, layer), design);
  });

  void it("installs again when a copy lost its node_modules", () => {
    const root = temporaryDirectory("materialize-lost-dep-");
    const design = writePackage(join(root, "packages", "design"), {
      name: "@fixture/design",
      version: "1.0.0",
    });
    const layer = writeModule(join(root, "packages", "module"));
    linkPackage(design, join(layer.path, "node_modules", "@fixture", "design"));
    const workspace = writeWorkspace(join(root, "workspace"));
    mkdirSync(join(workspace, "node_modules"));
    materializeLayers(workspace, [layer]);
    saveDepsHash(workspace, [layer.path]);

    assert.equal(needsInstall(workspace, [layer.path], false), true);
  });

  void it("names the workspace: dependency that resolves from nowhere", () => {
    const root = temporaryDirectory("materialize-missing-dep-");
    const layer = writeModule(join(root, "packages", "module"));
    const workspace = writeWorkspace(join(root, "workspace"));

    assert.throws(
      () => materializeLayers(workspace, [layer]),
      /@fixture\/design/,
    );
  });
});

interface FixturePackage {
  name: string;
  version?: string;
  private?: boolean;
  dependencies?: Record<string, string>;
}

function writePackage(path: string, manifest: FixturePackage): string {
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "package.json"), JSON.stringify(manifest));
  return realpathSync.native(path);
}

function writeModule(path: string): ResolvedLayer {
  writePackage(path, {
    name: "@fixture/module",
    version: "1.0.0",
    dependencies: { "@fixture/design": "workspace:~" },
  });
  return { path, packageName: "@fixture/module", priority: 10 };
}

function linkPackage(target: string, path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(target, path, "junction");
}

function writeWorkspace(path: string): string {
  writePackage(path, {
    name: "fixture-workspace",
    private: true,
    dependencies: { "@fixture/module": "workspace:*" },
  });
  writeFileSync(
    join(path, "pnpm-workspace.yaml"),
    "packages:\n  - frontend-modules/*\n",
  );
  return path;
}

function installedDesign(workspace: string, layer: ResolvedLayer): string {
  return realpathSync.native(
    join(
      getLayerWorkspacePath(workspace, layer),
      "node_modules",
      "@fixture",
      "design",
    ),
  );
}
