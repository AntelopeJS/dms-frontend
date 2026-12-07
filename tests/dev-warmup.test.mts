import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { OutgoingHttpHeaders, ServerResponse } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createServer, type Logger, normalizePath, type Plugin } from "vite";
import { rejectServerSourcesInClient } from "../templates/vue/client-server-guard.mjs";
import {
  holdWarmupUntilAnswered,
  warmPageSources,
} from "../templates/vue/server/dev-warmup.mjs";
import { responseOf } from "./helpers/http-doubles";

/** `writeHead` as Node accepts it, a `null` reason included, which its types leave out. */
interface NullReasonHead {
  writeHead(
    status: number,
    reason: string | null | undefined,
    headers: OutgoingHttpHeaders,
  ): ServerResponse;
}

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

function removeRoot(root: string): void {
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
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
    removeRoot(root);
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

/** Records the Vite errors a test expects, and prints nothing. */
function recordingLogger(errors: string[]): Logger {
  return {
    hasWarned: false,
    info: () => undefined,
    warn: () => undefined,
    warnOnce: () => undefined,
    error: (message) => void errors.push(message),
    clearScreen: () => undefined,
    hasErrorLogged: () => false,
  };
}

interface Transforms {
  /** `<environment> <file>` for each source a transform ran on. */
  ran: Set<string>;
  /** The most transforms that were running at once. */
  mostAtOnce: number;
}

/** Counts the transforms of `.ts` sources, which each take a while. */
function slowTransforms(transforms: Transforms): Plugin {
  let running = 0;
  return {
    name: "slow-transforms",
    async transform(_code, id) {
      if (!id.endsWith(".ts")) return null;
      running += 1;
      transforms.mostAtOnce = Math.max(transforms.mostAtOnce, running);
      await new Promise((settle) => setTimeout(settle, 30));
      running -= 1;
      transforms.ran.add(`${this.environment.name} ${normalizePath(id)}`);
      if (id.endsWith("fails.ts")) throw new Error("this source fails");
      return null;
    },
  };
}

const PAGES = Array.from({ length: 8 }, (_, index) => `app/page-${index}.ts`);

/**
 * A Vite server over a module's page sources, a failing one and server code,
 * whose optimizer entries list them all, as the workspace's do. The module
 * sits outside the Vite root, served under `/@fs/`, in a directory named
 * `server` that is not the module's own.
 */
async function pageSourcesServer(context: TestContext) {
  const root = temporaryRoot({
    "site/index.html": "<!doctype html>\n",
    ...Object.fromEntries(
      PAGES.map((page) => [
        `server/module/${page}`,
        "export const page = 1;\n",
      ]),
    ),
    "server/module/app/fails.ts": "export const fails = 1;\n",
    "server/module/app/types.d.ts": "export type Page = number;\n",
    "server/module/app/server/secret.ts": "export const secret = 1;\n",
    "server/module/dms.server.ts": "export const server = 1;\n",
  });
  const moduleRoot = join(root, "server", "module");
  const posixRoot = normalizePath(moduleRoot);
  const transforms: Transforms = { ran: new Set(), mostAtOnce: 0 };
  const errors: string[] = [];
  const devServer = await createServer({
    configFile: false,
    root: join(root, "site"),
    customLogger: recordingLogger(errors),
    plugins: [
      rejectServerSourcesInClient([moduleRoot]),
      slowTransforms(transforms),
    ],
    optimizeDeps: {
      noDiscovery: true,
      entries: [`${posixRoot}/app/**/*.ts`, `${posixRoot}/dms.server.ts`],
    },
    server: { middlewareMode: true, watch: null, ws: false },
  });
  context.after(async () => {
    await devServer.close();
    removeRoot(root);
  });
  return { devServer, transforms, errors, posixRoot };
}

void describe("the development server's warmup", () => {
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

  void it(
    "transforms the page sources for the server render, a few at a time, without server code, past a failing one",
    { timeout: 30_000 },
    async (context) => {
      const { devServer, transforms, errors, posixRoot } =
        await pageSourcesServer(context);

      await warmPageSources(devServer);

      const expected = [...PAGES, "app/fails.ts"].map(
        (page) => `ssr ${posixRoot}/${page}`,
      );
      assert.deepEqual([...transforms.ran].sort(), expected.sort());
      assert.ok(
        transforms.mostAtOnce <= 4,
        `${transforms.mostAtOnce} transforms ran at once`,
      );
      assert.ok(
        errors.some((message) => message.includes("this source fails")),
        "the failing source is logged",
      );
    },
  );

  void it(
    "transforms nothing while a response is open",
    { timeout: 30_000 },
    async (context) => {
      const { devServer, transforms } = await pageSourcesServer(context);
      const response = responseOf();
      holdWarmupUntilAnswered(response);

      const pass = warmPageSources(devServer);
      await delay(300);
      assert.equal(transforms.ran.size, 0);
      response.emit("close");
      await pass;

      assert.equal(transforms.ran.size, PAGES.length + 1);
    },
  );

  void it(
    "transforms past a stream left open once its head is written",
    { timeout: 30_000 },
    async (context) => {
      const { devServer, transforms } = await pageSourcesServer(context);
      const stream = responseOf();
      holdWarmupUntilAnswered(stream);
      stream.writeHead(200, { "content-type": "text/event-stream" });

      await warmPageSources(devServer);

      assert.equal(transforms.ran.size, PAGES.length + 1);
    },
  );

  void it("passes every writeHead argument through, a null reason included", () => {
    const response = responseOf();
    holdWarmupUntilAnswered(response);
    response.setHeader("x-kept", "1");

    const head: NullReasonHead = response;
    const returned = head.writeHead(200, null, { "x-added": "1" });

    assert.equal(returned, response);
    assert.equal(response.getHeader("x-added"), "1");
    assert.equal(response.getHeader("x-kept"), "1");
  });
});
