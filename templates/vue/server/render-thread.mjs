import { parentPort } from "node:worker_threads";
import { serverReads } from "./in-place-render.mjs";
import { serverRendered } from "./page-render.mjs";
import { ssrRenderer } from "./ssr-module.mjs";
import { isRecord } from "./type-guards.mjs";

/**
 * Renders a page with the reads of its request, and keeps of the result what
 * the server uses: the status of an error without its `data`, which can be a
 * value no thread can be sent, and the completed reads only when the page asks
 * to be rendered again.
 *
 * @param {import("./render-workers.mjs").RenderOrder} order
 * @param {AbortSignal} gone
 * @returns {Promise<import("./render-workers.mjs").RenderAnswer>}
 */
async function render({ page, props, cookies, headers, kept }, gone) {
  /** @type {unknown} */
  const parsed = JSON.parse(props);
  const reads = serverReads(() => headers, gone, kept);
  const { error, ...result } = await serverRendered(
    { ...page, props: isRecord(parsed) ? parsed : {} },
    reads,
    cookies,
    undefined,
    gone,
  );
  return {
    result: { ...result, error: error && { statusCode: error.statusCode } },
    completed: result.redirect ? kept.completed : undefined,
  };
}

/**
 * What drops each page under way, by its id. An `AbortSignal` cannot be sent to
 * a thread, so the server sends a message once the client of a page left.
 *
 * @type {Map<number, AbortController>}
 */
const underWay = new Map();

parentPort?.on(
  "message",
  /** @param {{ id: number, order?: import("./render-workers.mjs").RenderOrder, isDropped?: true }} request */
  async ({ id, order, isDropped }) => {
    if (isDropped) return underWay.get(id)?.abort(new Error("Page dropped"));
    const gone = new AbortController();
    underWay.set(id, gone);
    try {
      const answer = order
        ? await render(order, gone.signal)
        : (await ssrRenderer(undefined)).frontendRoutes();
      parentPort?.postMessage({ id, answer });
    } catch (error) {
      parentPort?.postMessage({ id, error });
    } finally {
      underWay.delete(id);
    }
  },
);
