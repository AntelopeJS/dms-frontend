import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createServer, normalizePath } from "vite";
import { devWatchOptions } from "../templates/vue/dev-watch.mjs";
import { readText } from "./helpers/files";

function write(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

/**
 * The files a development server's watcher reported while `act` ran. Its
 * outDir is the template's `dist/client`, the one Vite ignores by itself; the
 * default `dist` would hide every other build output.
 */
async function watchedFiles(
  root: string,
  act: () => Promise<void>,
): Promise<string[]> {
  const server = await createServer({
    root,
    configFile: false,
    logLevel: "silent",
    optimizeDeps: { noDiscovery: true },
    build: { outDir: "dist/client" },
    server: { middlewareMode: true, ws: false, watch: devWatchOptions(root) },
  });
  try {
    const seen = new Set<string>();
    for (const event of ["add", "change", "unlink"])
      server.watcher.on(event, (file: string) =>
        seen.add(normalizePath(file).slice(root.length + 1)),
      );
    await act();
    return [...seen];
  } finally {
    await server.close();
  }
}

void describe("the development server's file watcher", () => {
  void it(
    "reports the sources but not the build output the workspace writes",
    { timeout: 30_000 },
    async (context) => {
      const root = realpathSync.native(
        mkdtempSync(join(tmpdir(), "dms-dev-watch-")),
      );
      context.after(() =>
        rmSync(root, { recursive: true, force: true, maxRetries: 5 }),
      );
      write(root, "src/seed.ts", "export {};\n");
      write(root, "dist/server/seed.js", "export {};\n");

      const seen = await watchedFiles(root, async () => {
        for (let round = 0; round < 5; round += 1) {
          write(
            root,
            "dist/server/email-renderer.js",
            `export const n = ${round};\n`,
          );
          write(root, "dist/server/locales/en.json", `{"n":${round}}\n`);
          write(
            root,
            "dist/ssr/ssr-renderer.js",
            `export const n = ${round};\n`,
          );
          write(root, "src/seed.ts", `export const n = ${round};\n`);
          await delay(100);
        }
      });

      assert.ok(
        seen.includes("src/seed.ts"),
        `the source change was not reported: ${seen.join(", ")}`,
      );
      assert.deepEqual(
        seen.filter((file) => file.startsWith("dist/")),
        [],
        "the watcher reported build output",
      );
    },
  );

  void it("is what the template's Vite config gives the development server", () => {
    assert.match(
      readText(resolve("templates/vue/vite.config.ts")),
      /watch: devWatchOptions\(import\.meta\.dirname\)/,
    );
  });
});
