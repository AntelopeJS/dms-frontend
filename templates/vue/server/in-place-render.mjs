import { ofetch } from "ofetch";
import { UI_HEADER_PREFIX } from "./auth/backend.mjs";
import { isBackendUrl } from "./proxy-redirects.mjs";
import { publicBackendUrls } from "./public-options.mjs";

/**
 * How many times one request renders a page in place of a same-path redirect
 * before it answers the redirect: a page that keeps changing its query.
 */
const IN_PLACE_RENDERS = 2;

const JSON_TYPE = /^application\/(?:[\w.+-]+\+)?json\s*(?:;|$)/i;

/**
 * An answer of the backend, in values a render worker can be sent, and which
 * render of the request read it.
 *
 * @typedef {{
 *   text: string,
 *   url: string,
 *   head: { status: number, statusText: string, headers: [string, string][] },
 *   render: number
 * }} KeptAnswer
 */

/**
 * The answers a request's renders completed, by the key of their read, and how
 * many renders ended before this one. A write leaves no `completed` for the
 * rest of the request: any answer may be out of date from then on.
 *
 * @typedef {{ completed: Map<string, KeptAnswer> | undefined, renders: number }} KeptReads
 */

/**
 * @param {KeptReads} kept
 * @param {string} [method]
 */
function dropOnWrite(kept, method = "GET") {
  if (!/^(?:GET|HEAD)$/i.test(method)) kept.completed = undefined;
}

/**
 * The key of a `GET` as it leaves, once its hooks ran: its address and all its
 * headers, the session's access token among them.
 *
 * @param {Parameters<typeof fetch>[0]} target
 * @param {RequestInit} init
 * @returns {string | undefined}
 */
function sentReadKey(target, init) {
  const isGet = (init.method ?? "GET").toUpperCase() === "GET";
  if (!isGet || init.body || init.cache || target instanceof Request)
    return undefined;
  return JSON.stringify([String(target), [...new Headers(init.headers)]]);
}

/** @param {Response} response */
function isKeepable({ status, redirected, headers }) {
  const type = headers.get("content-type");
  return status === 200 && !redirected && (!type || JSON_TYPE.test(type));
}

/**
 * Keeps an answer once its whole body arrived, unless a write left meanwhile.
 *
 * @param {KeptReads} kept
 * @param {string} key
 * @param {Response} response
 */
async function keepAnswer(kept, key, response) {
  const { url, status, statusText, headers } = response;
  const head = { status, statusText, headers: [...headers] };
  try {
    const text = await response.text();
    kept.completed?.set(key, { text, url, head, render: kept.renders });
  } catch {}
}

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
 *
 * After `reuseCompletedReads()`, a `GET` that a previous render of the request
 * completed is given the same answer without reaching the backend, when it
 * leaves for the same address with the same headers. Its hooks run and its body
 * is parsed as for any answer. Only a JSON `200` that no redirect led to is
 * reused, never a stream nor a read with a `cache` option. Once a render sent a
 * write, every later read of the request reaches the backend.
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
  kept = { completed: new Map(), renders: 0 },
) {
  /**
   * @param {string} path
   * @param {import("ofetch").FetchOptions} [options]
   */
  const read = (path, options = {}) => {
    dropOnWrite(kept, options.method);
    const relayed = new Headers(backendHeaders());
    const headers = new Headers(relayed);
    new Headers(options.headers).forEach((value, name) => {
      if (name.startsWith(UI_HEADER_PREFIX)) return;
      headers.set(name, value);
      relayed.delete(name);
    });
    /** @type {Promise<void> | undefined} */
    let keeping;
    /**
     * @param {Parameters<typeof fetch>[0]} target
     * @param {RequestInit} init
     */
    const keptOrFetched = async (target, init) => {
      dropOnWrite(kept, init.method);
      const key =
        options.responseType === "stream"
          ? undefined
          : sentReadKey(target, init);
      const answer = key ? kept.completed?.get(key) : undefined;
      if (answer && answer.render < kept.renders) {
        init.signal?.throwIfAborted();
        return Object.defineProperty(
          new Response(answer.text, answer.head),
          "url",
          { value: answer.url },
        );
      }
      const response = await fetch(target, init);
      if (key && isKeepable(response))
        keeping = keepAnswer(kept, key, response.clone());
      return response;
    };
    /** @type {typeof fetch} */
    const send = (target, init) => {
      const signal = eitherSignal(gone, init?.signal);
      if (reachesDmsBackend(target))
        return keptOrFetched(target, { ...init, signal });
      const own = new Headers(init?.headers);
      relayed.forEach((value, name) => {
        if (own.get(name) === value) own.delete(name);
      });
      return keptOrFetched(target, { ...init, signal, headers: own });
    };
    /** @type {Promise<unknown>} */
    const answer = ofetch.create({}, { fetch: send })(path, {
      ...options,
      baseURL: process.env.DMS_API_BASE_URL,
      headers,
    });
    return answer.then(
      async (data) => {
        await keeping;
        return data;
      },
      /** @param {unknown} error */ (error) => {
        if (gone?.aborted) return new Promise(() => {});
        throw error;
      },
    );
  };
  return Object.assign(read, {
    backendHeaders,
    kept,
    reuseCompletedReads: () => {
      kept.renders++;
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
