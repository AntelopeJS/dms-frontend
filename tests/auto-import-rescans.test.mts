import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import ui from "nuxt-ui-auto-imports/vite";
import {
  createServer,
  type HmrContext,
  normalizePath,
  type Plugin,
} from "vite";
import { oneAutoImportRescanAtATime } from "../templates/vue/auto-import-rescans.mjs";
import { writeFixture } from "./fixtures/server-modules";
import { isFunction } from "./helpers/guards";

const workspaces: string[] = [];
after(() => {
  for (const root of workspaces.splice(0))
    rmSync(root, { recursive: true, force: true });
});

const COMPOSABLES = 30;

/**
 * Counts the events Vite hands it. Vite runs the plugins' hooks one after
 * another, in their order: before the auto-import plugin, an event has
 * arrived; after it, the plugin is done with it.
 */
function observer(
  name: string,
  enforce: "post" | undefined,
  count: () => void,
): Plugin {
  return {
    name,
    enforce,
    hotUpdate() {
      if (this.environment.name === "client") count();
    },
  };
}

/**
 * A dev server whose auto-import plugin is `@nuxt/ui`'s, as the Vite config
 * builds it, on one module that auto-imports its `app/composables`. Its own
 * rescans are counted, and they can be held once they have read the files.
 */
async function devServer() {
  const root = realpathSync(mkdtempSync(resolve(".auto-import-rescans-")));
  workspaces.push(root);
  const module = join(root, "frontend-modules", "acme");
  for (let index = 0; index < COMPOSABLES; index++)
    writeFixture(
      module,
      `app/composables/useThing${index}.ts`,
      `export function useThing${index}() { return ${index}; }\n`,
    );
  const scanned = normalizePath(module);
  const dirs = [
    { glob: `${scanned}/app/composables/**/*`, types: true },
    { glob: `!${scanned}/**/app/build/**`, types: true },
    { glob: `!${scanned}/**/*.d.{ts,mts,cts}`, types: true },
  ];
  const plugins = [
    ui({
      components: false,
      autoImport: { dirs, dirsScanOptions: { types: true }, dts: false },
    }),
  ].flat();
  const autoImport = plugins.find(
    ({ name }) => name === "unplugin-auto-import",
  );
  const rescan = autoImport?.handleHotUpdate;
  assert.ok(autoImport && isFunction(rescan));
  const rescans = { started: 0, running: 0, peak: 0 };
  let gate: Promise<void> | undefined;
  let read = () => {};
  autoImport.handleHotUpdate = async function (update: HmrContext) {
    rescans.started++;
    rescans.peak = Math.max(rescans.peak, ++rescans.running);
    try {
      await rescan.call(this, update);
      if (gate) {
        read();
        await gate;
      }
    } finally {
      rescans.running--;
    }
  };
  const events = { seen: 0, done: 0 };
  const server = await createServer({
    root,
    configFile: false,
    logLevel: "silent",
    server: { middlewareMode: true, watch: null, ws: false },
    plugins: [
      observer("seen", undefined, () => events.seen++),
      oneAutoImportRescanAtATime(plugins, dirs),
      observer("done", "post", () => events.done++),
    ],
  });
  return {
    module,
    rescans,
    /** Holds the rescans that start from now on once they read the files. */
    hold() {
      let release = () => {};
      gate = new Promise<void>((resolve) => (release = resolve));
      const reading = new Promise<void>((resolve) => (read = resolve));
      return {
        reading,
        release: () => {
          gate = undefined;
          release();
        },
      };
    },
    /** Hands Vite file events, and waits until the plugin has them. */
    async emit(...changes: ["add" | "change" | "unlink", string][]) {
      const seen = events.seen + changes.length;
      for (const [event, path] of changes)
        server.watcher.emit(event, join(module, path));
      while (events.seen < seen) await delay(5);
    },
    /** Waits until the plugin is done with every event it has. */
    async settled() {
      while (events.done < events.seen) await delay(5);
    },
    /**
     * The names the plugin imports into a file that uses each of `names`. A
     * removed file it still imports fails the transform.
     */
    async imported(names: string[]) {
      const file = `src/${names.join("-")}.ts`;
      writeFixture(root, file, `export const used = [${names.join(", ")}];\n`);
      const result = await server.transformRequest(`/${file}`);
      return names.filter((name) =>
        new RegExp(`import \\{[^}]*\\b${name}\\b`).test(result?.code ?? ""),
      );
    },
    close: () => server.close(),
  };
}

void describe("the auto-import plugin on a dev server", () => {
  void it("rescans one time at once, and once more for the files changed meanwhile", async () => {
    const server = await devServer();
    try {
      const held = server.hold();
      await server.emit(["change", "app/composables/useThing0.ts"]);
      await held.reading;
      writeFixture(
        server.module,
        "app/composables/useAddedLater.ts",
        "export function useAddedLater() { return 0; }\n",
      );
      rmSync(join(server.module, "app/composables/useThing1.ts"));
      const changed = Array.from(
        { length: COMPOSABLES - 2 },
        (_, index): ["change", string] => [
          "change",
          `app/composables/useThing${index + 2}.ts`,
        ],
      );
      await server.emit(
        ["add", "app/composables/useAddedLater.ts"],
        ["unlink", "app/composables/useThing1.ts"],
        ...changed,
      );
      held.release();
      await server.settled();
      assert.equal(server.rescans.started, 2);
      assert.equal(server.rescans.peak, 1);
      assert.deepEqual(
        await server.imported(["useAddedLater", "useThing1", "useThing2"]),
        ["useAddedLater", "useThing2"],
      );
    } finally {
      await server.close();
    }
  });

  void it("imports a composable added on its own, and drops one removed on its own", async () => {
    const server = await devServer();
    try {
      writeFixture(
        server.module,
        "app/composables/useAdded.ts",
        "export function useAdded() { return 0; }\n",
      );
      await server.emit(["add", "app/composables/useAdded.ts"]);
      await server.settled();
      rmSync(join(server.module, "app/composables/useThing0.ts"));
      await server.emit(["unlink", "app/composables/useThing0.ts"]);
      await server.settled();
      assert.deepEqual(await server.imported(["useAdded", "useThing0"]), [
        "useAdded",
      ]);
    } finally {
      await server.close();
    }
  });

  void it("does not rescan for a file the scan does not read", async () => {
    const server = await devServer();
    try {
      writeFixture(server.module, "app/build/private.ts", "export {};\n");
      writeFixture(server.module, "app/pages/Index.vue", "<template />\n");
      await server.emit(
        ["change", "app/build/private.ts"],
        ["change", "app/pages/Index.vue"],
      );
      await server.settled();
      assert.equal(server.rescans.started, 0);
    } finally {
      await server.close();
    }
  });
});
