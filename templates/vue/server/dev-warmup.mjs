import { ENTRY_STYLESHEET_LINK } from "./dev-styles.mjs";
import { ssrRenderer } from "./ssr-module.mjs";

/** @typedef {import("vite").ViteDevServer} ViteDevServer */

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
