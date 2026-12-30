import { createFilter } from "vite";
import { isFunction } from "./server/type-guards.mjs";

/**
 * @typedef {import("vite").HmrContext} HmrContext
 * @typedef {import("vite").MinimalPluginContextWithoutEnvironment} HookContext
 * @typedef {{ latest: { context: HookContext, update: HmrContext }, done: Promise<unknown> }} QueuedRescan
 */

/**
 * Lets the auto-import plugin rescan its directories one time at once, and
 * when a file is added or removed too.
 *
 * The plugin rescans every directory on each file event, and a rescan opens
 * all their files together, 302 for the dms layers. Nothing merges the
 * events: a batch of changed files started a rescan each, all at once, until
 * the process ran out of file handles (EMFILE). Its event filter also takes
 * the excluded globs (`!.../app/build/**`) for directories, so any file of
 * the workspace started one. And it listens to Vite's `handleHotUpdate`,
 * which Vite calls for a changed file only: a composable added, renamed or
 * removed was seen at the next restart.
 *
 * Now any change to a file the scan reads, an addition or a removal included,
 * starts a rescan, and only such a change. One rescan runs at a time; changes
 * that arrive during it start one more rescan after it, which reads the files
 * as they are then. Each change's update waits for the rescan that reads it.
 * Plugins without the auto-import plugin, as with `autoImport: false`, are
 * returned as they are.
 *
 * @template {import("vite").Plugin | import("vite").Plugin[]} Plugins
 * @param {Plugins} plugins what `@nuxt/ui`'s `ui()` returns
 * @param {readonly { glob: string }[]} dirs the auto-import directories handed to it
 * @returns {Plugins}
 */
export function oneAutoImportRescanAtATime(plugins, dirs) {
  const plugin = [plugins]
    .flat()
    .find(({ name }) => name === "unplugin-auto-import");
  const rescan = plugin?.handleHotUpdate;
  if (!plugin || !isFunction(rescan)) return plugins;
  const globs = dirs.map(({ glob }) => glob);
  const scanned = createFilter(
    globs.filter((glob) => !glob.startsWith("!")),
    globs.filter((glob) => glob.startsWith("!")).map((glob) => glob.slice(1)),
    { resolve: false },
  );
  /** @type {Promise<unknown> | undefined} */
  let running;
  /** @type {QueuedRescan | undefined} */
  let next;
  /**
   * @param {HookContext} context
   * @param {HmrContext} update
   */
  const start = (context, update) => {
    const run = Promise.resolve(rescan.call(context, update)).finally(() => {
      if (running === run) running = undefined;
    });
    running = run;
    return run;
  };
  /**
   * @param {HookContext} context
   * @param {HmrContext} update
   */
  const request = (context, update) => {
    if (next) {
      next.latest.context = context;
      next.latest.update = update;
      return next.done;
    }
    if (!running) return start(context, update);
    const latest = { context, update };
    const startNext = () => {
      next = undefined;
      return start(latest.context, latest.update);
    };
    next = { latest, done: running.then(startNext, startNext) };
    return next.done;
  };
  delete plugin.handleHotUpdate;
  plugin.hotUpdate = async function ({ file, timestamp, read, server }) {
    if (this.environment.name !== "client" || !scanned(file)) return;
    await request(this, { file, timestamp, read, server, modules: [] });
  };
  return plugins;
}
