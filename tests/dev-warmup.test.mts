import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it, type TestContext } from "node:test";

const SERVER = resolve("templates/vue/server.mjs");
const READY = /Server ready on http:\/\/127\.0\.0\.1:\d+/;
const RENDERER_LOADED = "ssr renderer evaluated";

function temporaryRoot(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "dms-dev-warmup-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

/**
 * The output of a server started in `root` up to its ready line; rejects if
 * it exits first. The root is removed once the server has exited.
 */
async function outputUntilReady(
  context: TestContext,
  root: string,
): Promise<string> {
  const server = spawn(process.execPath, [SERVER], {
    cwd: root,
    env: { ...process.env, PORT: "0", HOST: "127.0.0.1", DMS_DEV: "true" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = new Promise((settle) => server.once("exit", settle));
  context.after(async () => {
    server.kill();
    await exited;
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  let output = "";
  return await new Promise<string>((settle, fail) => {
    server.stdout.on("data", (chunk: Buffer) => {
      output += chunk;
      if (READY.test(output)) settle(output);
    });
    server.stderr.on("data", (chunk: Buffer) => (output += chunk));
    server.on("exit", (code) =>
      fail(new Error(`server exited (${code}) before ready: ${output}`)),
    );
  });
}

void describe("the development server's first-page warmup", () => {
  void it(
    "announces ready only once the SSR renderer is loaded",
    { timeout: 30_000 },
    async (context) => {
      const root = temporaryRoot({
        "vite.config.mjs": `export default { logLevel: "silent", optimizeDeps: { noDiscovery: true }, server: { watch: null, ws: false } };`,
        "ssr-renderer.ts": `await new Promise((settle) => setTimeout(settle, 500));
console.log(${JSON.stringify(RENDERER_LOADED)});
export function registerDmsIconCollections() {}
`,
      });
      const output = await outputUntilReady(context, root);
      const loaded = output.indexOf(RENDERER_LOADED);
      assert.ok(loaded !== -1, `the renderer was not loaded:\n${output}`);
      assert.ok(loaded < output.search(READY), "the renderer loads first");
    },
  );
});
