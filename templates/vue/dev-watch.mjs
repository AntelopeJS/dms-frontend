import { join } from "node:path";
import { normalizePath } from "vite";

/**
 * The file watcher options of the development server: it leaves `dist` alone.
 * Every build the workspace runs writes there: the client bundle, the server
 * bundle, the e-mail bundle (`dist/server`, rebuilt in watch mode while `dev`
 * runs) and the server modules. Vite's own default ignores the outDir of its
 * config only (`dist/client`), so the others reached the watcher as a flood of
 * file events that kept the server busy at rest. Nothing the development
 * server serves is read from `dist`.
 *
 * A function, not a glob: the workspace path may hold glob characters.
 *
 * @param {string} root The workspace the development server is rooted in.
 * @returns {import("vite").WatchOptions}
 */
export function devWatchOptions(root) {
  const output = normalizePath(join(root, "dist"));
  return {
    ignored: (/** @type {string} */ path) => {
      const file = normalizePath(path);
      return file === output || file.startsWith(`${output}/`);
    },
  };
}
