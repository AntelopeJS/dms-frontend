import assert from "node:assert/strict";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { it } from "node:test";
import { setupWorkspace } from "../src/common";
import { temporaryDirectory } from "./fixtures/temporary-directory.mts";
import { useIsolatedHome } from "./helpers/isolated-home";
import { closeServer, startBackend } from "./helpers/manifest-backend";

useIsolatedHome();

/** A `pnpm` that installs nothing, first on the PATH. */
function useIdlePnpm(): void {
  const bin = temporaryDirectory("dms-idle-pnpm-");
  writeFileSync(join(bin, "pnpm"), "#!/usr/bin/env node\n");
  chmodSync(join(bin, "pnpm"), 0o755);
  writeFileSync(join(bin, "pnpm.cmd"), "@exit /b 0\r\n");
  process.env.PATH = `${bin}${delimiter}${process.env.PATH}`;
}

void it("sets one workspace up for one run at a time", async () => {
  useIdlePnpm();
  const path = join(temporaryDirectory("dms-setup-lock-"), "module");
  mkdirSync(path);
  writeFileSync(
    join(path, "package.json"),
    JSON.stringify({
      name: "@fixture/module",
      engines: { "@antelopejs/dms-frontend": "*" },
    }),
  );
  const renderer = { name: "vue", version: "3" };
  const modules = [{ name: "module", path, priority: 0, renderer }];
  const { server, baseUrl } = await startBackend(
    200,
    JSON.stringify({ version: 2, modules }),
  );
  const events: string[] = [];
  const setUp = async (run: string): Promise<void> => {
    await setupWorkspace({
      force: true,
      mode: "dev",
      backendUrl: baseUrl,
      beforeInstall: async () => {
        events.push(`${run} installs`);
        await new Promise((resolve) => setTimeout(resolve, 500));
        events.push(`${run} installed`);
      },
    });
  };
  try {
    await Promise.all([setUp("a"), setUp("b")]);
  } finally {
    await closeServer(server);
  }
  const [first, second] = events[0].startsWith("a") ? ["a", "b"] : ["b", "a"];
  assert.deepEqual(events, [
    `${first} installs`,
    `${first} installed`,
    `${second} installs`,
    `${second} installed`,
  ]);
});
