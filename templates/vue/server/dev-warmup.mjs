import { glob } from "tinyglobby";
import { ENTRY_STYLESHEET_LINK } from "./dev-styles.mjs";
import { ssrRenderer } from "./ssr-module.mjs";

/** @typedef {import("vite").ViteDevServer} ViteDevServer */

/**
 * Transforms the background pass runs at once, while no request is open.
 * Only the SSR environment is warmed: a client transform also starts, unbounded,
 * the transforms of every static import, which a request opened meanwhile
 * would wait behind.
 */
const BACKGROUND_TRANSFORMS = 4;

/** A response open longer than this, a stream, no longer holds the pass back. */
const LONGEST_HOLD_MS = 60_000;

/** Responses the server has not finished, each holding the pass back. */
let openResponses = 0;
/** @type {(() => void)[]} */
const resumeWhenIdle = [];

/** A module's server entry, or a file under a `server/` directory. */
const SERVER_SOURCE = /\/server\/|\/dms\.server\.[cm]?[jt]sx?$/;

/**
 * Loads what any first page needs, so a request no longer waits for it: the
 * SSR renderer with every module's registration, the client entry's static
 * graph and the entry stylesheet Tailwind compiles. A renderer that fails to
 * load is logged; the first page then reports the same error, with Vite's
 * overlay, instead of the server never starting.
 *
 * @param {ViteDevServer} devServer
 * @returns {Promise<void>}
 */
export async function warmFirstPage(devServer) {
  const { client } = devServer.environments;
  await Promise.all([
    ssrRenderer(devServer).catch(
      /** @param {unknown} error */ (error) =>
        devServer.config.logger.error(
          `The SSR renderer failed to load before the first page: ${String(error)}`,
          { timestamp: true },
        ),
    ),
    client.warmupRequest("/main.ts"),
    client.warmupRequest(ENTRY_STYLESHEET_LINK),
  ]);
}

/**
 * The page sources the dependency optimizer crawls (`optimizeDeps.entries`),
 * as module URLs, without the modules' server code, which no page imports.
 *
 * @param {ViteDevServer} devServer
 * @returns {Promise<string[]>}
 */
async function pageSourceUrls(devServer) {
  const { root, optimizeDeps } = devServer.config;
  if (!optimizeDeps.entries) return [];
  const files = await glob(optimizeDeps.entries, {
    absolute: true,
    cwd: root,
    ignore: ["**/node_modules/**", "**/*.d.ts"],
  });
  return files
    .map((file) =>
      file.startsWith(`${root}/`) ? file.slice(root.length) : `/@fs/${file}`,
    )
    .filter((url) => !SERVER_SOURCE.test(url));
}

/**
 * Holds the background pass back until `response` closes. Rendering a page
 * loads modules one import after the other, and any transform running beside
 * it delays every step of that chain.
 *
 * @param {import("node:events").EventEmitter} response
 */
export function holdWarmupUntilClosed(response) {
  openResponses += 1;
  let held = true;
  const release = () => {
    if (!held) return;
    held = false;
    openResponses -= 1;
    if (openResponses === 0)
      for (const resume of resumeWhenIdle.splice(0)) resume();
  };
  response.once("close", release);
  setTimeout(release, LONGEST_HOLD_MS).unref();
}

/** @returns {Promise<void> | undefined} */
function untilIdle() {
  if (openResponses === 0) return undefined;
  return new Promise((resume) => resumeWhenIdle.push(resume));
}

/**
 * Transforms every page source for the SSR environment, a few at a time and
 * only while the server answers no request, so the first visit to each page
 * finds them ready. Meant to run once the server answers: it never rejects,
 * and a source that fails to transform is logged by Vite and skipped.
 *
 * @param {ViteDevServer} devServer
 * @returns {Promise<void>}
 */
export async function warmPageSources(devServer) {
  const { ssr } = devServer.environments;
  try {
    const queue = await pageSourceUrls(devServer);
    const transformNext = async () => {
      for (let url = queue.shift(); url; url = queue.shift()) {
        await untilIdle();
        await ssr.warmupRequest(url);
      }
    };
    await Promise.all(
      Array.from({ length: BACKGROUND_TRANSFORMS }, transformNext),
    );
  } catch (error) {
    devServer.config.logger.error(
      `Warming the page sources stopped: ${String(error)}`,
      { timestamp: true },
    );
  }
}
