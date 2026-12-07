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
  getLayerWorkspacePath,
  installDeps,
  materializeLayers,
  needsInstall,
  saveDepsHash,
  type ResolvedLayer,
} from "../src/common";
import { temporaryDirectory } from "./fixtures/temporary-directory.mts";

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

void describe("materializeLayers through symlinks and dot-named folders", () => {
  void it("copies a layer reached through a symlink while the workspace path is real", () => {
    const root = temporaryDirectory("materialize-linked-");
    const real = writeLayer(join(root, "real-module"));
    const layer = { ...real, path: join(root, "module") };
    symlinkSync(real.path, layer.path, "junction");
    const workspace = join(real.path, "tmp", "workspace");
    mkdirSync(workspace, { recursive: true });

    materializeLayers(workspace, [layer]);

    const copy = getLayerWorkspacePath(workspace, layer);
    assert.ok(existsSync(join(copy, "app", "page.vue")), "app is copied");
    assert.equal(existsSync(join(copy, "tmp", "workspace")), false);
  });

  void it("follows a symlink in the layer to a folder that holds the workspace", () => {
    const layer = writeLayer(
      join(temporaryDirectory("materialize-link-in-"), "module"),
    );
    symlinkSync(
      join(layer.path, "playground"),
      join(layer.path, "app", "shared"),
      "junction",
    );
    const workspace = join(layer.path, "playground", "tmp", "workspace");
    mkdirSync(workspace, { recursive: true });

    materializeLayers(workspace, [layer]);

    const copy = getLayerWorkspacePath(workspace, layer);
    assert.ok(
      existsSync(join(copy, "app", "shared", "notes.md")),
      "the linked folder is copied",
    );
    assert.equal(
      existsSync(join(copy, "app", "shared", "tmp", "workspace")),
      false,
    );
    assert.equal(
      existsSync(join(copy, "playground", "tmp", "workspace")),
      false,
    );
  });

  void it("skips a symlink in the layer back to a folder above it that holds the workspace", () => {
    const layer = writeLayer(
      join(temporaryDirectory("materialize-link-up-"), "module"),
    );
    symlinkSync(layer.path, join(layer.path, "app", "root"), "junction");
    const workspace = join(layer.path, "tmp", "workspace");
    mkdirSync(workspace, { recursive: true });

    materializeLayers(workspace, [layer]);

    const copy = getLayerWorkspacePath(workspace, layer);
    assert.ok(existsSync(join(copy, "app", "page.vue")), "app is copied");
    assert.equal(existsSync(join(copy, "app", "root")), false);
    assert.equal(existsSync(join(copy, "tmp", "workspace")), false);
  });

  void it("skips a symlink in a nested folder back to a folder above it", () => {
    const layer = writeLayer(
      join(temporaryDirectory("materialize-link-nested-"), "module"),
    );
    mkdirSync(join(layer.path, "app", "sub"));
    writeFileSync(join(layer.path, "app", "sub", "part.vue"), "<template />\n");
    symlinkSync(
      join(layer.path, "app"),
      join(layer.path, "app", "sub", "loop"),
      "junction",
    );
    const workspace = temporaryDirectory("materialize-link-nested-workspace-");

    materializeLayers(workspace, [layer]);

    const copy = getLayerWorkspacePath(workspace, layer);
    assert.ok(
      existsSync(join(copy, "app", "sub", "part.vue")),
      "sub is copied",
    );
    assert.equal(existsSync(join(copy, "app", "sub", "loop")), false);
  });

  void it("leaves out the blocklisted entries of a folder named like ..b", () => {
    const layer = writeLayer(
      join(temporaryDirectory("materialize-dotdot-"), "module"),
    );
    mkdirSync(join(layer.path, "..b", "node_modules", "dep"), {
      recursive: true,
    });
    writeFileSync(join(layer.path, "..b", "notes.md"), "notes\n");
    writeFileSync(
      join(layer.path, "..b", "node_modules", "dep", "index.js"),
      "\n",
    );
    const workspace = temporaryDirectory("materialize-dotdot-workspace-");

    materializeLayers(workspace, [layer]);

    const copy = getLayerWorkspacePath(workspace, layer);
    assert.ok(existsSync(join(copy, "..b", "notes.md")), "..b is copied");
    assert.equal(existsSync(join(copy, "..b", "node_modules")), false);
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

function writeLayer(path: string): ResolvedLayer {
  mkdirSync(join(path, "app"), { recursive: true });
  mkdirSync(join(path, "playground"), { recursive: true });
  writeFileSync(
    join(path, "package.json"),
    JSON.stringify({ name: "@fixture/module" }),
  );
  writeFileSync(join(path, "app", "page.vue"), "<template />\n");
  writeFileSync(join(path, "playground", "notes.md"), "notes\n");
  return { path, packageName: "@fixture/module", priority: 10 };
}
