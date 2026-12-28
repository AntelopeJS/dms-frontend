import { setImmediate } from "node:timers/promises";
import { inertiaAppHtml, isSsrPage } from "./inertia.mjs";
import { ssrRenderer } from "./ssr-module.mjs";
import { isNumber, isObjectLike } from "./type-guards.mjs";

/** @typedef {import("./inertia.mjs").InertiaPage} InertiaPage */
/** @typedef {import("../ssr-renderer.ts").DmsSsrResult} DmsSsrResult */

/** @type {Promise<void>} */
let lastTurn = Promise.resolve();

/**
 * Resolves in a turn of the event loop of its own. Started in one turn, the
 * renders of the pages read together would run back to back, and the server
 * would only notice after the last one which clients left meanwhile.
 *
 * @returns {Promise<void>}
 */
function renderTurn() {
  lastTurn = lastTurn.then(() => setImmediate());
  return lastTurn;
}

/**
 * The page document's app for the client to render, with nothing rendered on
 * the server.
 *
 * @param {InertiaPage} page
 * @returns {DmsSsrResult}
 */
export function clientRenderedShell(page) {
  return {
    body: inertiaAppHtml(page),
    head: { headTags: "", htmlAttrs: "", bodyAttrs: "" },
    overlays: "",
    modules: [],
  };
}

/**
 * Logs why the server render of a page failed, and gives its client-rendered
 * shell: with the page's own error status when it is an error page, else 500.
 *
 * @param {InertiaPage} page
 * @param {unknown} error
 * @returns {DmsSsrResult}
 */
export function failedRender(page, error) {
  console.error(
    "DMS SSR render failed; falling back to client rendering",
    error,
  );
  const { error: pageError } = page.props;
  const statusCode =
    isObjectLike(pageError) && isNumber(pageError.statusCode)
      ? pageError.statusCode
      : 500;
  return { ...clientRenderedShell(page), error: { statusCode } };
}

/**
 * The page rendered on the server by the renderer of this thread, or
 * `failedRender` when the render fails. Rejects once `gone` aborts, before the
 * render starts or during it.
 *
 * @param {InertiaPage} page
 * @param {import("./in-place-render.mjs").ServerReads} serverFetch
 * @param {string | undefined} requestCookies
 * @param {import("vite").ViteDevServer | undefined} devServer
 * @param {AbortSignal} [gone]
 * @returns {Promise<DmsSsrResult>}
 */
export async function serverRendered(
  page,
  serverFetch,
  requestCookies,
  devServer,
  gone,
) {
  await renderTurn();
  try {
    gone?.throwIfAborted();
    const renderer = await ssrRenderer(devServer);
    if (!isSsrPage(page))
      throw new TypeError("The page has no path and no page props to render");
    return await renderer.renderDmsPage(
      page,
      serverFetch,
      requestCookies,
      gone,
    );
  } catch (error) {
    if (gone?.aborted) throw error;
    return failedRender(page, error);
  }
}
