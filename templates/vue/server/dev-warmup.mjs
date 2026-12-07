import { glob } from "tinyglobby";
import { SERVER_SOURCES_GUARD } from "../client-server-guard.mjs";
import { ENTRY_STYLESHEET_LINK } from "./dev-styles.mjs";
import { ssrRenderer } from "./ssr-module.mjs";

/** @typedef {import("vite").ViteDevServer} ViteDevServer */
/** @typedef {import("node:http").OutgoingHttpHeaders | import("node:http").OutgoingHttpHeader[]} HeadFields */
/**
 * `writeHead` with every argument Node accepts, a `null` reason included, so
 * a replacement passes them through as they come.
 *
 * @typedef {{ writeHead(status: number, reason?: string | HeadFields | null, headers?: HeadFields): import("node:http").ServerResponse }} HeadWriter
 */

/**
 * Transforms the background pass runs at once, while no request is open.
 * Only the SSR environment is warmed: a client transform also starts, unbounded,
 * the transforms of every static import, which a request opened meanwhile
 * would wait behind.
 */
const BACKGROUND_TRANSFORMS = 4;

/** A response that writes no head for this long no longer holds the pass back. */
const LONGEST_HOLD_MS = 60_000;

/** Responses the server has not finished, each holding the pass back. */
let openResponses = 0;
/** @type {(() => void)[]} */
const resumeWhenIdle = [];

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
 * Whether a file is a module's server code, as the client guard tells it: a
 * `server/` directory or a `dms.server.*` inside a module root.
 *
 * @param {ViteDevServer} devServer
 * @returns {(file: string) => boolean}
 */
function serverSourceTest(devServer) {
  /** @type {import("vite").Plugin<import("../client-server-guard.mjs").ServerSourcesApi> | undefined} */
  const guard = devServer.config.plugins.find(
    (plugin) => plugin.name === SERVER_SOURCES_GUARD,
  );
  return guard?.api?.isServerSource ?? (() => false);
}

/**
 * The page sources the dependency optimizer crawls (`optimizeDeps.entries`),
 * as module URLs, without declaration files and the modules' server code,
 * which no page imports. An ignore pattern only applies under `root`, so both
 * are filtered by path.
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
    ignore: ["**/node_modules/**"],
  });
  const isServerSource = serverSourceTest(devServer);
  return files
    .filter((file) => !file.endsWith(".d.ts") && !isServerSource(file))
    .map((file) =>
      file.startsWith(`${root}/`) ? file.slice(root.length) : `/@fs/${file}`,
    );
}

/**
 * Holds the background pass back until `response` writes its head or closes.
 * Rendering a page loads modules one import after the other, and any transform
 * running beside it delays every step of that chain. A page and a module are
 * transformed or rendered before their head is written; past it, a response
 * only sends what is ready, so a stream (`text/event-stream`) left open holds
 * nothing back.
 *
 * @param {import("node:http").ServerResponse} response
 */
export function holdWarmupUntilAnswered(response) {
  openResponses += 1;
  let held = true;
  const release = () => {
    if (!held) return;
    held = false;
    clearTimeout(timer);
    openResponses -= 1;
    if (openResponses === 0)
      for (const resume of resumeWhenIdle.splice(0)) resume();
  };
  const timer = setTimeout(release, LONGEST_HOLD_MS).unref();
  response.once("close", release);
  /** @type {HeadWriter} */
  const head = response;
  const writeHead = head.writeHead.bind(response);
  /** @param {Parameters<HeadWriter["writeHead"]>} args */
  response.writeHead = (...args) => {
    release();
    return writeHead(...args);
  };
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
