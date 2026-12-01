import type { Plugin } from "vite";

/**
 * What a `registerVitePlugins` function may return, as in a Vite
 * configuration's `plugins`, except that a Promise is refused: Vite's
 * configuration is built synchronously.
 */
export type DmsVitePluginEntry =
  | Plugin
  | false
  | null
  | undefined
  | readonly DmsVitePluginEntry[];

/** What the function given to `registerVitePlugins` receives. */
export interface DmsVitePluginContext {
  /**
   * The absolute path of the AntelopeJS project the application is built
   * for: the project `ajs dms build` reads, or the one `ajs dms dev` reads its
   * modules from. `ajs dms prepare`, `ajs dms prepare-types` and
   * `ajs dms verify-source` give the directory they run in.
   */
  readonly projectRoot: string;
}

/**
 * What a frontend module's `dms.frontend.build.ts` declares about how the
 * application is built from it. Read when Vite starts, by `ajs dms dev` and
 * `ajs dms build` alike.
 */
export interface DmsFrontendBuild {
  /**
   * Makes every export of the files under these directories available to
   * the whole application without an import, in scripts and templates.
   *
   * Each entry is a directory relative to the module root, and may hold glob
   * patterns: `layers/*\/app/composables` covers that directory of every
   * layer. Nothing under an `app/build/` directory is ever auto-imported: it
   * holds the module's private code, which its own files import by path.
   * A declaration file (`.d.ts`, `.d.mts`, `.d.cts`) is never auto-imported
   * either: it has no runtime value.
   */
  registerAutoImports(directories: readonly string[]): void;

  /**
   * Adds Vite plugins to the application's build, for `ajs dms dev`,
   * `ajs dms build` and the preview alike, to the e-mail bundle, and to the
   * bundle of each web worker it starts with `new Worker(new URL(...))`.
   *
   * `create` runs in the build process each time Vite loads a configuration,
   * the application's or the e-mail bundle's, and once more for each worker
   * bundle. It receives the project root, and returns real Vite plugin objects (an array, each with a `name`; false,
   * null and undefined entries are skipped and nested arrays flattened, as in a
   * Vite configuration) or nothing. It is synchronous: a Promise is refused,
   * because the configuration is built synchronously. The plugins come after
   * the renderer's own plugins, in module order, then in the order of the
   * calls. A value that is not an array of plugin objects, or an error thrown
   * by `create` or by any hook of a plugin (the function `configureServer`
   * returns included), fails Vite with a message that names the module.
   */
  registerVitePlugins(
    create: (
      context: DmsVitePluginContext,
    ) => readonly DmsVitePluginEntry[] | undefined,
  ): void;
}

export type DmsFrontendBuildSetup = (build: DmsFrontendBuild) => void;

/**
 * Declares how the application is built from a frontend module, as the
 * default export of its `dms.frontend.build.ts`:
 *
 * ```ts
 * import { defineDmsFrontendBuild } from "#dms/frontend-build";
 *
 * export default defineDmsFrontendBuild((build) => {
 *   build.registerAutoImports(["layers/*\/app/composables"]);
 *   build.registerVitePlugins(() => [boundaryPlugin()]);
 * });
 * ```
 *
 * A module without this file has nothing auto-imported and adds no plugin. The file runs in
 * Node.js when Vite starts, not in the application: it may import Node.js
 * built-ins, never the application's own code.
 */
export function defineDmsFrontendBuild(
  setup: DmsFrontendBuildSetup,
): DmsFrontendBuildSetup {
  return setup;
}
