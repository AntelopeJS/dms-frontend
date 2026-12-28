import { SHARE_ENV, Worker } from "node:worker_threads";
import { failedRender, serverRendered } from "./page-render.mjs";
import { ssrRenderer } from "./ssr-module.mjs";

/** @typedef {import("../ssr-renderer.ts").DmsSsrResult} DmsSsrResult */
/** @typedef {import("../ssr-renderer.ts").DmsFrontendRoutes} DmsFrontendRoutes */
/** @typedef {import("./inertia.mjs").InertiaPage} InertiaPage */
/** @typedef {import("vite").ViteDevServer} ViteDevServer */

/**
 * A page to render, with all that a render reads of its request. The page holds
 * no props: they travel as the JSON the browser gets, so that a value a module
 * gave the page shows a render nothing its `toJSON` hides.
 *
 * @typedef {{
 *   page: InertiaPage,
 *   props: string,
 *   cookies: string | undefined,
 *   headers: Record<string, string>,
 *   kept: import("./in-place-render.mjs").KeptReads
 * }} RenderOrder
 */

/**
 * A rendered page, with the reads its request completed so far when the page
 * asks to be rendered again.
 *
 * @typedef {{ result: DmsSsrResult, completed?: Map<string, unknown> }} RenderAnswer
 */

const RENDER_THREAD_URL = new URL("./render-thread.mjs", import.meta.url);
/** As long as `fetch` waits for a backend to answer. */
const ANSWER_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * How many threads render the pages of a production server:
 * `DMS_RENDER_WORKERS` when it is a whole number, else none. Without any, and
 * in development, the server renders in its own thread.
 *
 * @param env The server's environment
 */
export function renderWorkerCount(env = process.env) {
  if (env.DMS_DEV === "true") return 0;
  const count = env.DMS_RENDER_WORKERS?.trim() ?? "";
  return /^\d+$/.test(count) ? Number(count) : 0;
}

/**
 * Starts a thread that renders pages until it ends: by an uncaught error, a
 * `process.exit` or a lack of memory in a module's code, or because it answered
 * nothing for `ANSWER_TIMEOUT_MS`. All it was asked and did not answer then
 * fails.
 */
function startWorker() {
  const thread = new Worker(RENDER_THREAD_URL, { env: SHARE_ENV });
  thread.unref();
  /** @type {Map<number, { resolve: (answer: unknown) => void, reject: (error: unknown) => void }>} */
  const waiting = new Map();
  let hasEnded = false;
  let lastId = 0;
  let lastAnswerAt = 0;
  /** @type {unknown} */
  let cause;
  thread.on(
    "message",
    /** @param {{ id: number, answer?: unknown, error?: unknown }} message */
    ({ id, answer, error }) => {
      lastAnswerAt = performance.now();
      if (error === undefined) waiting.get(id)?.resolve(answer);
      else waiting.get(id)?.reject(error);
    },
  );
  thread.on("error", (error) => {
    cause = error;
  });
  thread.on("exit", (code) => {
    hasEnded = true;
    cause ??= new Error(`The render worker exited with code ${code}`);
    console.error("DMS render worker stopped", cause);
    for (const { reject } of waiting.values()) reject(cause);
  });
  /**
   * @overload Asks the routes of the renderer, once it is loaded.
   * @returns {Promise<DmsFrontendRoutes>}
   */
  /**
   * @overload Asks a page, and tells the thread to drop it once `gone` aborts.
   * The thread answers a dropped page too: one that does not is stuck, and is
   * ended as for any other page.
   * @param {RenderOrder} order
   * @param {AbortSignal} [gone]
   * @returns {Promise<RenderAnswer>}
   */
  /**
   * @param {RenderOrder} [order]
   * @param {AbortSignal} [gone]
   */
  function ask(order, gone) {
    const id = ++lastId;
    const askedAt = performance.now();
    const drop = () => thread.postMessage({ id, isDropped: true });
    /** @type {NodeJS.Timeout} */
    let timer;
    return new Promise((resolve, reject) => {
      waiting.set(id, { resolve, reject });
      timer = setTimeout(() => {
        const error = new Error("The render worker did not answer in time");
        if (lastAnswerAt >= askedAt) return reject(error);
        cause = error;
        void thread.terminate();
      }, ANSWER_TIMEOUT_MS);
      thread.postMessage({ id, order });
      gone?.addEventListener("abort", drop);
    }).finally(() => {
      clearTimeout(timer);
      gone?.removeEventListener("abort", drop);
      waiting.delete(id);
    });
  }
  const routes = ask();
  routes.catch(() => {});
  return {
    ask,
    routes,
    load: () => waiting.size,
    hasEnded: () => hasEnded,
  };
}

/**
 * The threads that render this server's pages. None by default, in development,
 * nor in a process that imports the server: pages then render in the process
 * itself.
 *
 * @type {ReturnType<typeof startWorker>[]}
 */
let workers = [];

/** @type {DmsFrontendRoutes | undefined} */
let routes;

/**
 * Has `count` threads render the pages of this server, which then never loads
 * the renderer itself.
 *
 * @param {number} count
 */
export function startRenderWorkers(count) {
  workers = Array.from({ length: count }, startWorker);
}

/**
 * The thread with the fewest pages to render. One that ended is replaced here,
 * for the next page and not before, so that a renderer that ends its thread as
 * it loads is not started over and over.
 */
function nextWorker() {
  workers = workers.map((worker) =>
    worker.hasEnded() ? startWorker() : worker,
  );
  return workers.reduce((least, worker) =>
    worker.load() < least.load() ? worker : least,
  );
}

/**
 * The routes of the renderer, kept once a thread gave them: no visit waits for
 * a render to look one up.
 *
 * @param {ViteDevServer | undefined} devServer
 * @returns {Promise<DmsFrontendRoutes>}
 */
export async function frontendRoutes(devServer) {
  if (workers.length === 0)
    return (await ssrRenderer(devServer)).frontendRoutes();
  return (routes ??= await nextWorker().routes);
}

/**
 * `serverRendered` in one of the threads, which makes the reads itself, or in
 * this one when there is none. Rejects once `gone` aborts.
 *
 * @param {InertiaPage} page
 * @param {import("./in-place-render.mjs").ServerReads} reads
 * @param {string | undefined} cookies
 * @param {ViteDevServer | undefined} devServer
 * @param {AbortSignal} [gone]
 * @returns {Promise<DmsSsrResult>}
 */
export async function renderedPage(page, reads, cookies, devServer, gone) {
  if (workers.length === 0)
    return serverRendered(page, reads, cookies, devServer, gone);
  const { backendHeaders, kept } = reads;
  try {
    gone?.throwIfAborted();
    const order = {
      page: { ...page, props: {} },
      props: JSON.stringify(page.props),
      cookies,
      headers: backendHeaders(),
      kept,
    };
    const { result, completed } = await nextWorker().ask(order, gone);
    if (completed) kept.completed = completed;
    return result;
  } catch (error) {
    if (gone?.aborted) throw error;
    return failedRender(page, error);
  }
}
