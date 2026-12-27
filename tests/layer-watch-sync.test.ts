import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import {
  getLayerWorkspacePath,
  materializeLayers,
  type ResolvedLayer,
  startLayerWatchers,
  writeFrontendModuleRegistry,
} from "../src/common";
import { temporaryDirectory } from "./fixtures/temporary-directory.mts";
import { readText } from "./helpers/files";
import { useIsolatedHome } from "./helpers/isolated-home";
import { eventually, memory, writeFile } from "./helpers/layer-watch";

useIsolatedHome();

/** A module set up in a workspace, whose watcher `watch` starts. */
function watchedModule(context: TestContext) {
  const root = temporaryDirectory("dms-layer-watch-sync-");
  const source = join(root, "module");
  const workspace = join(root, "workspace");
  const layer: ResolvedLayer = {
    path: source,
    packageName: "@fixture/module",
    priority: 0,
  };
  writeFile(join(source, "package.json"), '{ "name": "@fixture/module" }');
  writeFile(join(source, "app", "page.vue"), "first");
  mkdirSync(workspace);
  const copy = getLayerWorkspacePath(workspace, layer);
  return {
    source,
    copy,
    setUp: () => {
      materializeLayers(workspace, [layer]);
      writeFrontendModuleRegistry(workspace, [layer]);
    },
    watch: () => {
      let notices = "";
      const stop = startLayerWatchers(workspace, [layer], memory.ui, (text) => {
        notices += `${text}\n`;
      });
      context.after(stop);
      return () => notices;
    },
    copied: (path: string): string | undefined =>
      existsSync(join(copy, path)) ? readText(join(copy, path)) : undefined,
  };
}

void describe("the dev watcher's copy of a module", () => {
  void it("follows edits in a module with a link back to its own folder", async (context) => {
    const module = watchedModule(context);
    symlinkSync("..", join(module.source, "app", "up"), "junction");
    module.setUp();
    module.watch();
    let edits = 0;
    await eventually(
      () => writeFile(join(module.source, "app", "page.vue"), `${++edits}`),
      () => module.copied("app/page.vue") === `${edits}`,
    );
    assert.equal(module.copied("app/up/package.json"), undefined);
  });

  void it(
    "outlives a folder it cannot read, and says so",
    { skip: process.platform === "win32" || process.getuid?.() === 0 },
    async (context) => {
      const module = watchedModule(context);
      const locked = join(module.source, "locked");
      module.setUp();
      const notices = module.watch();
      let edits = 0;
      const edit = () =>
        writeFile(join(module.source, "app", "page.vue"), `${++edits}`);
      await eventually(edit, () => module.copied("app/page.vue") !== "first");

      mkdirSync(locked, { mode: 0 });
      context.after(() => chmodSync(locked, 0o700));
      await eventually(
        () => {},
        () => notices().includes("is not fully watched"),
      );
      const seen = edits;
      await eventually(
        edit,
        () => Number(module.copied("app/page.vue")) > seen,
      );
      assert.equal(notices().match(/is not fully watched/g)?.length, 1);
    },
  );

  void it("applies an edit while another file is written without a pause", async (context) => {
    const module = watchedModule(context);
    module.setUp();
    module.watch();
    let lines = 0;
    const log = setInterval(
      () => writeFile(join(module.source, `${++lines % 5}.log`), `${lines}`),
      20,
    );
    context.after(() => clearInterval(log));
    let edits = 0;
    await eventually(
      () => writeFile(join(module.source, "app", "page.vue"), `${++edits}`),
      () => module.copied("app/page.vue") !== "first",
    );
    assert.ok(Number(module.copied("app/page.vue")) > 0);
  });

  void it("catches up with edits made before the watcher starts", async (context) => {
    const module = watchedModule(context);
    writeFile(join(module.source, "app", "old", "gone.vue"), "gone");
    module.setUp();
    writeFile(join(module.source, "app", "page.vue"), "second");
    writeFile(join(module.source, "app", "new.vue"), "new");
    rmSync(join(module.source, "app", "old"), { recursive: true });
    module.watch();
    await eventually(
      () => {},
      () =>
        module.copied("app/page.vue") === "second" &&
        module.copied("app/new.vue") === "new" &&
        module.copied("app/old/gone.vue") === undefined,
    );
    assert.equal(module.copied("app/new.vue"), "new");
  });

  void it("follows a file replaced by a folder, and a folder by a file", async (context) => {
    const module = watchedModule(context);
    const utils = join(module.source, "app", "utils");
    const pages = join(module.source, "app", "pages");
    writeFile(utils, "file");
    writeFile(join(pages, "index.vue"), "folder");
    module.setUp();
    const notices = module.watch();
    let edits = 0;
    const edit = () =>
      writeFile(join(module.source, "app", "page.vue"), `${++edits}`);
    await eventually(edit, () => module.copied("app/page.vue") !== "first");

    rmSync(utils);
    writeFile(join(utils, "index.ts"), "folder");
    rmSync(pages, { recursive: true });
    writeFile(pages, "file");
    await eventually(
      () => {},
      () =>
        module.copied("app/utils/index.ts") === "folder" &&
        statSync(join(module.copy, "app", "pages")).isFile(),
    );
    assert.equal(module.copied("app/pages"), "file");
    assert.equal(notices(), "");
  });
});
