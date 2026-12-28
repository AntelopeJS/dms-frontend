import { ofetch } from "ofetch";
import { UI_HEADER_PREFIX } from "./auth/backend.mjs";
import { isBackendUrl } from "./proxy-redirects.mjs";
import { publicBackendUrls } from "./public-options.mjs";

/**
 * How many times one request renders a page in place of a same-path redirect
 * before it answers the redirect: a page that keeps changing its query.
 */
const IN_PLACE_RENDERS = 2;

/**
 * The key of a backend read a later render of the same request may reuse: a
 * plain JSON `GET`, without hooks that would expect to see the response.
 *
 * @param {string} path
 * @param {import("ofetch").FetchOptions} options
 * @param {Headers} headers
 * @returns {string | undefined}
 */
function reusableReadKey(path, options, headers) {
  const method = (options.method ?? "GET").toUpperCase();
  if (method !== "GET" || options.body !== undefined) return undefined;
  if (options.responseType && options.responseType !== "json") return undefined;
  if (options.parseResponse) return undefined;
  if (Object.keys(options).some((name) => /^on[A-Z]/.test(name)))
    return undefined;
  return JSON.stringify([
    path,
    options.query ?? options.params ?? null,
    [...headers],
  ]);
}

/**
 * The reads a request's renders completed, by their key, and whether a render
 * is given them.
 *
 * @typedef {{ completed: Map<string, unknown>, isReused: boolean }} KeptReads
 */

/**
 * The reads of a request's server renders, with the switch that lets a later
 * render reuse the completed ones. `backendHeaders` and `kept` are all a
 * render worker needs to make the same reads.
 *
 * @typedef {((path: string, options?: import("ofetch").FetchOptions) => Promise<unknown>) & {
 *   backendHeaders: () => Record<string, string>,
 *   kept: KeptReads,
 *   reuseCompletedReads: () => void
 * }} ServerReads
 */

/**
 * `url` with a loopback host written one way, as the session cookie's scope
 * reads it: `localhost` and `127.0.0.1` name one backend.
 *
 * @param {string} url
 */
function canonicalLoopback(url) {
  return url.replace(
    /(?<=^https?:\/\/)(?:localhost|\[::1\])(?=[:/?#]|$)/i,
    "127.0.0.1",
  );
}

/**
 * @param {AbortSignal | undefined} gone
 * @param {AbortSignal | null | undefined} own
 */
function eitherSignal(gone, own) {
  return gone && own ? AbortSignal.any([gone, own]) : (gone ?? own);
}

/** @param {Parameters<typeof fetch>[0]} target What a read ends up fetching */
function reachesDmsBackend(target) {
  const url = target instanceof Request ? target.url : String(target);
  return [process.env.DMS_API_BASE_URL ?? "", ...publicBackendUrls()].some(
    (address) =>
      isBackendUrl(canonicalLoopback(url), canonicalLoopback(address)),
  );
}

/**
 * The reads of a request's server renders. One of the DMS backend, by its path
 * or by its full address, is sent with the request's `backendHeaders()`, the
 * session's access token among them, and the read's own headers. One of any
 * other address is sent with its own headers alone. An `x-dms-ui-*` header
 * among those is dropped: the backend sees one only when the client sent it.
 * After `reuseCompletedReads()`, a later
 * render of the same request is given a copy of each read a previous render
 * completed instead of reading the backend again.
 *
 * A read returns a copy: the render that read it may still change the object it
 * got. A body that cannot be copied is read again.
 *
 * Once `gone` aborts, its reads are cancelled and never settle: a render told
 * of the failure would go on to its error page, which nobody receives.
 *
 * @param {() => Record<string, string>} backendHeaders
 * @param {AbortSignal} [gone]
 * @param {KeptReads} [kept]
 * @returns {ServerReads}
 */
export function serverReads(
  backendHeaders,
  gone,
  kept = { completed: new Map(), isReused: false },
) {
  /**
   * @param {string} path
   * @param {import("ofetch").FetchOptions} [options]
   */
  const read = (path, options = {}) => {
    const relayed = new Headers(backendHeaders());
    const headers = new Headers(relayed);
    new Headers(options.headers).forEach((value, name) => {
      if (name.startsWith(UI_HEADER_PREFIX)) return;
      headers.set(name, value);
      relayed.delete(name);
    });
    /** @type {typeof fetch} */
    const send = (target, init) => {
      const signal = eitherSignal(gone, init?.signal);
      if (reachesDmsBackend(target)) return fetch(target, { ...init, signal });
      const own = new Headers(init?.headers);
      relayed.forEach((value, name) => {
        if (own.get(name) === value) own.delete(name);
      });
      return fetch(target, { ...init, signal, headers: own });
    };
    const key = reusableReadKey(path, options, headers);
    if (kept.isReused && key && kept.completed.has(key))
      return Promise.resolve(structuredClone(kept.completed.get(key)));
    /** @type {Promise<unknown>} */
    const answer = ofetch.create({}, { fetch: send })(path, {
      ...options,
      baseURL: process.env.DMS_API_BASE_URL,
      headers,
    });
    const reading = answer.catch(
      /** @param {unknown} error */ (error) => {
        if (gone?.aborted) return new Promise(() => {});
        throw error;
      },
    );
    if (!key) return reading;
    return reading.then((data) => {
      try {
        kept.completed.set(key, structuredClone(data));
      } catch {}
      return data;
    });
  };
  return Object.assign(read, {
    backendHeaders,
    kept,
    reuseCompletedReads: () => {
      kept.isReused = true;
    },
  });
}

/**
 * Whether a document request renders `location` in place of redirecting to
 * it: a `GET` whose page only completes its query (`?workspace=`), on the
 * same path. Any other redirect keeps its own response.
 *
 * @param {import("node:http").IncomingMessage} request
 * @param {string} from
 * @param {string} location
 * @returns {boolean}
 */
function rendersInPlace(request, from, location) {
  if (request.method !== "GET" || location.includes("#")) return false;
  const current = new URL(from, "http://frontend.local");
  const target = new URL(location, current);
  return (
    target.origin === current.origin && target.pathname === current.pathname
  );
}

/**
 * Renders a page document with `render(page)`. A page that completes its
 * query as it renders (`router.replace` to the same path) is rendered again at
 * that query, with the props `propsAt(props, url)` gives, reusing the reads
 * the first render made (`fetch`), instead of being answered with a redirect
 * the browser would follow with a whole new request. The page served then
 * names the URL the document shows, which the browser puts in the address bar.
 *
 * A page that completes its query as it renders is rendered at that query in
 * the same request, rather than answered with a redirect.
 *
 * @template {{ url: string, props: unknown }} Page
 * @template {{ redirect?: string }} Rendered
 * @param {import("node:http").IncomingMessage} request
 * @param {Page} page
 * @param {ServerReads} fetch
 * @param {(page: Page) => Promise<Rendered>} render
 * @param {(props: Page["props"], url: URL) => Promise<Page["props"]>} propsAt
 * @returns {Promise<{ rendered: Rendered, served: Page }>}
 */
export async function renderInPlace(request, page, fetch, render, propsAt) {
  let rendered = await render(page);
  let served = page;
  for (
    let pass = 0;
    rendered.redirect &&
    pass < IN_PLACE_RENDERS &&
    rendersInPlace(request, served.url, rendered.redirect);
    pass++
  ) {
    const url = new URL(rendered.redirect, "http://frontend.local");
    const props = await propsAt(served.props, url);
    served = { ...served, url: `${url.pathname}${url.search}`, props };
    fetch.reuseCompletedReads();
    rendered = await render(served);
  }
  return { rendered, served };
}
