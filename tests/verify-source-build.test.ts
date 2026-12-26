import * as assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { CliError } from "@antelopejs/core/cli";
import { buildAndTypeCheck } from "../src/verify-source-build";
import { ViteWarnings } from "../src/vite-output";
import { temporaryDirectory } from "./fixtures/temporary-directory.mts";
import { readText } from "./helpers/files";

const VITE_BIN = join(
  dirname(require.resolve("vite/package.json")),
  "bin",
  "vite.js",
);

function workspaceBuildingWithVite84(vueTsc = ""): string {
  const workspace = temporaryDirectory("dms-verify-build-");
  const vite = JSON.stringify(VITE_BIN);
  const scripts = {
    "build:client": `node ${vite} build`,
    "build:ssr": `node ${vite} build --ssr ssr-renderer.ts --outDir dist/ssr`,
    "build:email": "node -e 0",
    "build:server": "node -e 0",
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
  const workspace = workspaceBuildingWithVite84(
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

  void it("says it ran out of memory when the kernel kills it", async () => {
    const workspace = workspaceBuildingWithVite84(
      'process.kill(process.pid, "SIGKILL")',
    );
    await assert.rejects(verify(workspace), (error) => {
      assert.ok(error instanceof CliError);
      assert.match(error.problem.reason ?? "", /ran out of memory/);
      return true;
    });
  });
});

void describe("The source verification's build steps", () => {
  void it("build the client and the SSR bundle of one project without Vite's command lock refusing the second", async () => {
    await assert.doesNotReject(
      buildAndTypeCheck(
        {
          workspace: workspaceBuildingWithVite84(),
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
