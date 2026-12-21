import * as assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { CliError } from "@antelopejs/core/cli";
import type { ResolvedLayer } from "../src/common";
import { materializeWorkspace } from "../src/verify-source-workspace";
import { vitePluginContext } from "../templates/vue/frontend-build-loader";
import { listTree } from "./helpers/files";
import { jsonAt, readJson } from "./helpers/json";
import { isText } from "./helpers/guards";
import { isPlainObject } from "../src/internal/plain-object";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function directory(prefix: string): string {
  const root = realpathSync(
    realpathSync.native(mkdtempSync(join(tmpdir(), prefix))),
  );
  roots.push(root);
  return root;
}

/** A pnpm lockfile whose `overrides:` section holds `lines`, as pnpm writes it. */
function lockfile(...lines: string[]): string {
  return [
    "lockfileVersion: '9.0'",
    "",
    "overrides:",
    ...lines.map((line) => `  ${line}`),
    "",
    "importers:",
    "",
    "  .: {}",
    "",
  ].join("\n");
}

const PROJECT = "project";
const MODULE = "project/frontend-vue";

/**
 * A frontend layer named `packageName` at `project/frontend-vue` in a
 * directory holding `files`, by path relative to that directory.
 */
function layer(
  packageName: string,
  files: Record<string, string> = {},
): ResolvedLayer {
  const root = directory("dms-layer-");
  const path = join(root, MODULE);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "dms.frontend.ts"), "export default {};\n");
  writeFileSync(
    join(path, "package.json"),
    JSON.stringify({ name: packageName, version: "1.0.0" }),
  );
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  return { path, packageName };
}

/** The `pnpm.overrides` the workspace verify-source installs writes, as written. */
function writtenOverrides(
  layers: ResolvedLayer[],
  localPackages: Record<string, string> = {},
) {
  const workspace = directory("dms-verify-workspace-");
  materializeWorkspace(workspace, layers, localPackages, workspace);
  const overrides = jsonAt(
    readJson(join(workspace, "package.json")),
    "pnpm",
    "overrides",
  );
  assert.ok(isPlainObject(overrides));
  return {
    workspace,
    overrides: Object.fromEntries(
      Object.entries(overrides).map(([name, spec]) => {
        assert.ok(isText(spec));
        return [name, spec];
      }),
    ),
  };
}

const PATH_SPEC = /^(file:|link:)(.*)$/;

/**
 * The `pnpm.overrides` of the workspace verify-source installs, each `file:`
 * and `link:` path resolved from the workspace as pnpm resolves it.
 */
function workspaceOverrides(
  layers: ResolvedLayer[],
  localPackages: Record<string, string> = {},
): Record<string, string> {
  const { workspace, overrides } = writtenOverrides(layers, localPackages);
  return Object.fromEntries(
    Object.entries(overrides).map(([name, spec]) => {
      const match = PATH_SPEC.exec(spec);
      return [
        name,
        match ? `${match[1]}${resolve(workspace, match[2] ?? "")}` : spec,
      ];
    }),
  );
}

void describe("the workspace verify-source installs", () => {
  void it("carries the overrides the layer's lockfile records, resolving file: and link: paths from it", () => {
    const module = layer("demo-frontend-vue", {
      [`${MODULE}/pnpm-lock.yaml`]: lockfile(
        "'@antelopejs/interface-database': file:../.tgz-deps/antelopejs-interface-database-abc1234.tgz",
        "local-tool: link:../tools/local-tool",
        "'@antelopejs/dms>@antelopejs/interface-core': 0.4.0",
        "left-pad: 1.3.0",
        "is-odd: workspace:*",
      ),
    });
    assert.deepEqual(workspaceOverrides([module]), {
      "@antelopejs/interface-database": `file:${join(module.path, "..", ".tgz-deps", "antelopejs-interface-database-abc1234.tgz")}`,
      "local-tool": `link:${join(module.path, "..", "tools", "local-tool")}`,
      "@antelopejs/dms>@antelopejs/interface-core": "0.4.0",
      "left-pad": "1.3.0",
      "demo-frontend-vue": "workspace:*",
    });
  });

  void it("reads the lockfile of the workspace the layer belongs to, not the layer's own overrides or stale lockfile", () => {
    const module = layer("demo-frontend-vue", {
      [`${PROJECT}/pnpm-workspace.yaml`]: "packages:\n  - frontend-vue\n",
      [`${PROJECT}/pnpm-lock.yaml`]: lockfile(
        "is-number: 6.0.0",
        "is-odd: file:.tgz-deps/is-odd-abc1234.tgz",
      ),
      [`${MODULE}/package.json`]: JSON.stringify({
        name: "demo-frontend-vue",
        pnpm: { overrides: { "is-number": "7.0.0" } },
      }),
      [`${MODULE}/pnpm-lock.yaml`]: lockfile("is-number: 7.0.0"),
    });
    assert.deepEqual(workspaceOverrides([module]), {
      "is-number": "6.0.0",
      "is-odd": `file:${join(module.path, "..", ".tgz-deps", "is-odd-abc1234.tgz")}`,
      "demo-frontend-vue": "workspace:*",
    });
  });

  void it("reads the layer's own lockfile in a workspace that gives each project one", () => {
    const module = layer("demo-frontend-vue", {
      [`${PROJECT}/pnpm-workspace.yaml`]: "packages:\n  - frontend-vue\n",
      [`${PROJECT}/.npmrc`]: "shared-workspace-lockfile=false\n",
      [`${PROJECT}/pnpm-lock.yaml`]: lockfile("is-number: 6.0.0"),
      [`${MODULE}/pnpm-lock.yaml`]: lockfile(
        "is-odd: file:../.tgz-deps/is-odd-abc1234.tgz",
      ),
    });
    assert.deepEqual(workspaceOverrides([module]), {
      "is-odd": `file:${join(module.path, "..", ".tgz-deps", "is-odd-abc1234.tgz")}`,
      "demo-frontend-vue": "workspace:*",
    });
  });

  void it("carries no overrides for a layer whose workspace has no lockfile", () => {
    const module = layer("demo-frontend-vue", {
      [`${PROJECT}/pnpm-workspace.yaml`]: "packages:\n  - frontend-vue\n",
      "pnpm-lock.yaml": lockfile("is-number: 6.0.0"),
    });
    assert.deepEqual(workspaceOverrides([module]), {
      "demo-frontend-vue": "workspace:*",
    });
  });

  void it("reads every document of a lockfile pnpm splits in two", () => {
    const module = layer("demo-frontend-vue", {
      [`${MODULE}/pnpm-lock.yaml`]: [
        "lockfileVersion: '9.0'",
        "",
        "importers:",
        "",
        "  .: {}",
        "",
        "---",
        lockfile("is-number: 6.0.0"),
      ].join("\n"),
    });
    assert.deepEqual(workspaceOverrides([module]), {
      "is-number": "6.0.0",
      "demo-frontend-vue": "workspace:*",
    });
  });

  void it("stops on a lockfile that does not parse, naming it", () => {
    const module = layer("demo-frontend-vue", {
      [`${MODULE}/pnpm-lock.yaml`]: [
        "<<<<<<< HEAD",
        lockfile("is-number: 6.0.0"),
        "=======",
        lockfile("is-number: 7.0.0"),
        ">>>>>>> main",
      ].join("\n"),
    });
    assert.throws(
      () => workspaceOverrides([module]),
      (error) =>
        error instanceof CliError &&
        error.problem.title.endsWith(
          `${join("frontend-vue", "pnpm-lock.yaml")} is not a pnpm lockfile`,
        ),
    );
  });

  void it("keeps the layers and --local-package links over the overrides a layer was installed with", () => {
    const local = directory("dms-local-");
    const module = layer("demo-frontend-vue", {
      [`${MODULE}/pnpm-lock.yaml`]: lockfile(
        "demo-frontend-vue: 2.0.0",
        "'@antelopejs/dms': 1.0.0",
      ),
    });
    assert.deepEqual(
      workspaceOverrides([module], { "@antelopejs/dms": local }),
      {
        "demo-frontend-vue": "workspace:*",
        "@antelopejs/dms": `link:${local}`,
      },
    );
  });
});

void describe("the files of the workspace verify-source installs", () => {
  void it("gives the workspace the tsconfig.json vue-tsc reads, under that name", () => {
    const workspace = directory("dms-verify-workspace-");
    materializeWorkspace(
      workspace,
      [layer("demo-frontend-vue")],
      {},
      workspace,
    );
    assert.ok(
      jsonAt(readJson(join(workspace, "tsconfig.json")), "files"),
      "the workspace tsconfig lists its root files",
    );
    assert.equal(existsSync(join(workspace, "tsconfig.workspace.json")), false);
  });

  void it("copies no jsconfig or tsconfig of a layer, whose extends would point outside the workspace", () => {
    const workspace = directory("dms-verify-workspace-");
    const extendsSource = JSON.stringify({
      extends: "../playground/.frontend-vue-types/tsconfig.json",
    });
    materializeWorkspace(
      workspace,
      [
        layer("demo-frontend-vue", {
          [`${MODULE}/jsconfig.json`]: extendsSource,
          [`${MODULE}/jsconfig.app.json`]: extendsSource,
          [`${MODULE}/app/jsconfig.json`]: extendsSource,
          [`${MODULE}/tsconfig.json`]: extendsSource,
          [`${MODULE}/app/config.json`]: "{}",
        }),
      ],
      {},
      workspace,
    );
    const copies = listTree(join(workspace, "frontend-modules"));
    assert.ok(copies.some((path) => path.endsWith("dms.frontend.ts")));
    assert.ok(copies.some((path) => path.endsWith(join("app", "config.json"))));
    assert.deepEqual(
      copies.filter((path) =>
        /(?:^|[\\/])[jt]sconfig[^\\/]*\.json$/.test(path),
      ),
      [],
    );
  });

  void it("gives the modules' Vite plugins the project verify-source runs for as their project root", () => {
    const workspace = directory("dms-verify-workspace-");
    const project = directory("dms-verify-project-");
    materializeWorkspace(workspace, [layer("demo-frontend-vue")], {}, project);
    assert.deepEqual(vitePluginContext(workspace), { projectRoot: project });
  });
});

void describe("the overrides of the workspace verify-source installs", () => {
  void it("writes every file: and link: path relative to the workspace, so it names no path of the machine", () => {
    const local = directory("dms-local-");
    const module = layer("demo-frontend-vue", {
      [`${MODULE}/pnpm-lock.yaml`]: lockfile(
        "is-odd: file:../.tgz-deps/is-odd-abc1234.tgz",
      ),
    });
    const { overrides } = writtenOverrides([module], {
      "@antelopejs/dms": local,
    });
    const paths = Object.values(overrides).flatMap((spec) => {
      const match = PATH_SPEC.exec(spec);
      return match ? [match[2] ?? ""] : [];
    });
    assert.equal(paths.length, 2);
    assert.deepEqual(
      paths.filter((path) => isAbsolute(path) || path.includes("\\")),
      [],
    );
  });
});
