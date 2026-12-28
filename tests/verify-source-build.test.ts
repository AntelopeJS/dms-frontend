import * as assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { CliError } from "@antelopejs/core/cli";
import {
  buildAndTypeCheck,
  writeIncludedFilesConfig,
} from "../src/verify-source-build";
import { ViteWarnings } from "../src/vite-output";
import { temporaryDirectory } from "./fixtures/temporary-directory.mts";
import { readText } from "./helpers/files";

const VITE_BIN = join(
  dirname(require.resolve("vite/package.json")),
  "bin",
  "vite.js",
);

const NO_BUILD = "node -e 0";

function verifiedWorkspace(
  vueTsc: string,
  [client, ssr] = [NO_BUILD, NO_BUILD],
): string {
  const workspace = temporaryDirectory("dms-verify-build-");
  const scripts = {
    "build:client": client,
    "build:ssr": ssr,
    "build:email": NO_BUILD,
    "build:server": NO_BUILD,
  };
  const files = {
    "package.json": JSON.stringify({ private: true, type: "module", scripts }),
    "index.html": '<script type="module" src="/main.js"></script>',
    "main.js": "console.log(1);",
    "ssr-renderer.ts": "export const render = 1;",
    "typecheck-loader.mjs": "",
    "tsconfig.verify.json": "{}",
    "node_modules/vue-tsc/bin/vue-tsc.js": vueTsc,
  };
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(workspace, file)), { recursive: true });
    writeFileSync(join(workspace, file), content);
  }
  return workspace;
}

function verify(workspace: string, nodeOptions?: string): Promise<void> {
  return buildAndTypeCheck(
    {
      workspace,
      env: { ...process.env, NODE_OPTIONS: nodeOptions },
      mapLine: (line) => line,
      warnings: new ViteWarnings(),
      isVerbose: false,
    },
    false,
  );
}

/** The `NODE_OPTIONS` `vue-tsc` runs with when the runner has `nodeOptions`. */
async function vueTscNodeOptions(nodeOptions?: string): Promise<string> {
  const workspace = verifiedWorkspace(
    'require("node:fs").writeFileSync("seen", process.env.NODE_OPTIONS ?? "")',
  );
  await verify(workspace, nodeOptions);
  return readText(join(workspace, "seen"));
}

void describe("The source verification's type check", () => {
  void it("has a 4 GB heap without one of the caller's, where Node's 2 GB default runs out on the DMS core layer", async () => {
    assert.equal(await vueTscNodeOptions(), "--max-old-space-size=4096");
  });

  void it("keeps the caller's heap size alone, which a default --max-old-space-size would override", async () => {
    assert.equal(
      await vueTscNodeOptions("--max-heap-size=3000"),
      "--max-heap-size=3000",
    );
  });

  void it(
    "says it ran out of memory when the kernel kills it",
    { skip: process.platform === "win32" },
    async () => {
      const workspace = verifiedWorkspace(
        'process.kill(process.pid, "SIGKILL")',
      );
      await assert.rejects(verify(workspace), (error) => {
        assert.ok(error instanceof CliError);
        assert.match(error.problem.reason ?? "", /ran out of memory/);
        return true;
      });
    },
  );
});

void describe("The source verification's build steps", () => {
  void it("build the client and the SSR bundle of one project without Vite's command lock refusing the second", async () => {
    const vite = JSON.stringify(VITE_BIN);
    await assert.doesNotReject(
      buildAndTypeCheck(
        {
          workspace: verifiedWorkspace("", [
            `node ${vite} build`,
            `node ${vite} build --ssr ssr-renderer.ts --outDir dist/ssr`,
          ]),
          env: process.env,
          mapLine: (line) => line,
          warnings: new ViteWarnings(),
          isVerbose: true,
        },
        false,
      ),
    );
  });
});

/** What TypeScript reports of a project test that uses the global `acme` of the package at `installed`, checked from a verification workspace. */
async function checkProjectTest(
  installed: string,
  types?: string[],
): Promise<string> {
  const root = realpathSync.native(temporaryDirectory("dms-include-types-"));
  const write = (file: string, content: string) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  };
  write(
    `project/node_modules/${installed}/index.d.ts`,
    "declare const acme: 1;",
  );
  write("project/node_modules/unrelated/index.d.ts", "declare const broken: ;");
  write("project/tests/acme.test.ts", "export const one: 1 = acme;");
  write(
    "project/tests/tsconfig.json",
    JSON.stringify({ compilerOptions: { types }, include: ["."] }),
  );
  const workspace = join(root, "workspace");
  write("workspace/frontend-paths.generated.json", "{}");
  write("workspace/globals.d.ts", "");
  write("workspace/auto-imports.verify.d.ts", "");
  copyFileSync(
    resolve("templates/vue/tsconfig-files.mjs"),
    join(workspace, "tsconfig-files.mjs"),
  );
  mkdirSync(join(workspace, "node_modules"));
  symlinkSync(
    dirname(require.resolve("typescript/package.json")),
    join(workspace, "node_modules/typescript"),
    "junction",
  );
  await writeIncludedFilesConfig(workspace, {
    globs: [],
    tsconfig: join(root, "project/tests/tsconfig.json"),
  });
  const { stdout } = spawnSync(
    process.execPath,
    [require.resolve("typescript/bin/tsc"), "-p", "tsconfig.include.json"],
    { cwd: workspace, encoding: "utf8" },
  );
  return stdout;
}

void describe("the type packages of a project tsconfig", () => {
  for (const { label, installed, types } of [
    { label: "an @types package", installed: "@types/acme", types: ["acme"] },
    { label: "a package outside @types", installed: "acme", types: ["acme"] },
    { label: "every @types package", installed: "@types/acme", types: ["*"] },
  ])
    void it(`come from the project: ${label}`, async () => {
      assert.equal(await checkProjectTest(installed, types), "");
    });
});
