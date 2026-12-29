import * as assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { it } from "node:test";
import { build, loadConfigFromFile } from "vite";
import { temporaryDirectory } from "./fixtures/temporary-directory.mts";
import {
  prepareProbeWorkspace,
  writeNuxtUiStub,
} from "./helpers/vite-workspace";

const PROBE = "__dmsVitePluginsWorkerProbe";

function projectSpawningWorker(): string {
  const root = temporaryDirectory("dms-worker-plugins-project-");
  for (const [path, content] of [
    [
      "entry.js",
      'new Worker(new URL("./work.js", import.meta.url), { type: "module" });\n',
    ],
    ["work.js", 'import { answer } from "./dep.js";\nconsole.log(answer);\n'],
    ["dep.js", "export const answer = 42;\n"],
  ])
    writeFileSync(join(root, path), content);
  return root;
}

void it("applies a module's registered Vite plugins to a worker's imports, with the recorded project root", async () => {
  const projectDir = temporaryDirectory("dms-worker-plugins-root-");
  const workspace = mkdtempSync(resolve(".vite-worker-plugins-"));
  const seen: string[] = [];
  Reflect.set(globalThis, PROBE, seen);
  try {
    prepareProbeWorkspace(workspace, PROBE, projectDir);
    writeNuxtUiStub(workspace);
    const loaded = await loadConfigFromFile(
      { command: "build", mode: "production" },
      join(workspace, "vite.config.ts"),
      workspace,
      "silent",
    );
    assert.ok(loaded);
    const root = projectSpawningWorker();

    await build({
      root,
      configFile: false,
      logLevel: "silent",
      worker: loaded.config.worker,
      build: {
        write: false,
        rolldownOptions: { input: join(root, "entry.js") },
      },
    });

    assert.ok(
      seen.some((id) => id.endsWith("dep.js")),
      `the probe saw no import of dep.js, only: ${seen.join(", ")}`,
    );
    assert.ok(seen.includes(`root:${projectDir}`), seen.join(", "));
  } finally {
    Reflect.deleteProperty(globalThis, PROBE);
    rmSync(workspace, { recursive: true, force: true });
  }
});
