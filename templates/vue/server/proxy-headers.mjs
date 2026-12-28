import { writesSession } from "./auth/session.mjs";
import { isOffSite } from "./inertia.mjs";
import { REDIRECT_STATUSES, relayedLocation } from "./proxy-redirects.mjs";
import { isString } from "./type-guards.mjs";

/**
 * Hop-by-hop headers describe the backend connection, not the client's one.
 * Forwarded, an explicit `connection: keep-alive` overrode the client's own
 * `Connection: close`, so Node kept the socket open until its idle timeout.
 */
const HOP_BY_HOP_HEADERS = [
  "connection",
  "keep-alive",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];

/**
 * `header` added to the backend's own `Vary`, once.
 *
 * @param {string | number | string[] | undefined} vary
 * @param {string} header
 */
function varyWith(vary, header) {
  const names = [vary ?? []]
    .flat()
    .join(",")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  const wanted = header.toLowerCase();
  if (names.some((name) => name === "*" || name.toLowerCase() === wanted))
    return names.join(", ");
  return [...names, header].join(", ");
}

/**
 * The status a relayed answer goes out with, its headers already set on
 * `response`. The router follows a redirect with its own request, which would
 * ask another site for a page and draw its answer: a router visit redirected
 * off the site gets 409 with `X-Inertia-Location`, which the browser loads.
 * A redirect varies on the router's header, so no cache hands a document
 * visit's redirect to the router.
 *
 * @param {import("node:http").IncomingMessage} request
 * @param {import("node:http").ServerResponse} response
 * @param {number} status
 * @returns {number}
 */
export function routerSafeStatus(request, response, status) {
  const location = response.getHeader("location");
  if (!REDIRECT_STATUSES.has(status) || !isString(location)) return status;
  response.setHeader("vary", varyWith(response.getHeader("vary"), "X-Inertia"));
  if (!request.headers["x-inertia"] || !isOffSite(location)) return status;
  response.removeHeader("location");
  response.setHeader("x-inertia-location", location);
  return 409;
}

/** A cache rule for shared caches alone, which wins over `Cache-Control`. */
const SHARED_CACHE_HEADER = /^(?:.+-)?(?:cdn-cache-control|surrogate-control)$/;

/**
 * Keeps an answer that writes or clears the session cookie, such as one whose
 * request renewed the session, out of shared caches: they would hand one
 * visitor's session to the next. Called once the answer's headers are set.
 *
 * @param {import("node:http").ServerResponse} response
 */
export function keepSessionPrivate(response) {
  if (!writesSession(response)) return;
  for (const name of response.getHeaderNames())
    if (SHARED_CACHE_HEADER.test(name)) response.removeHeader(name);
  const stated = String(response.getHeader("cache-control") ?? "");
  if (!/(?:^|[\s,])(?:private|no-store)(?:$|[\s,])/i.test(stated))
    response.setHeader("cache-control", "private, no-cache");
}

/**
 * One type, of a document no script runs in and whose viewer the browser does
 * not open in a sandbox.
 */
const UNSANDBOXED_TYPE =
  /^(?:application\/pdf|(?:audio|video)\/[\w.+-]+)\s*(?:;[^,]*)?$/i;

/**
 * Has the browser show a stored file, which someone uploaded, apart from the
 * dashboard whose address it is on: the declared type is the type, and a
 * document it opens runs no script and has no origin. A `Content-Disposition`
 * tells a file from a page the backend serves; XML, SVG included, is a file
 * either way. A policy the backend states itself is kept.
 *
 * @param {Record<string, string>} headers The backend's headers, by lower-case name
 */
export function isolateStoredFile(headers) {
  headers["x-content-type-options"] ??= "nosniff";
  const type = headers["content-type"] ?? "";
  const isFile = "content-disposition" in headers || /xml/i.test(type);
  if (isFile && !UNSANDBOXED_TYPE.test(type.trim()))
    headers["content-security-policy"] ??= "sandbox";
}

/**
 * Writes the backend's status and end-to-end headers on `response`. With an
 * `encoding`, the proxy compresses the body itself: its length is no longer
 * known, and a strong validator no longer names these bytes. A `Location` on
 * the backend's origin becomes the same path on the frontend's when
 * `isProxiedPath` says the frontend proxies it (see `relayedLocation`). The
 * cookies the frontend already set on `response`, a renewed session for
 * instance, go out with the backend's (see `keepSessionPrivate`).
 *
 * @param {import("node:http").ServerResponse} response
 * @param {Pick<Response, "status" | "headers" | "url">} upstream
 * @param {string | undefined} encoding
 * @param {boolean} [varies]
 * @param {(pathname: string) => boolean} [isProxiedPath]
 */
export function writeProxyHeaders(
  response,
  upstream,
  encoding,
  varies = false,
  isProxiedPath,
) {
  const headers = Object.fromEntries(upstream.headers);
  const named = (headers.connection ?? "")
    .split(",")
    .map((name) => name.trim().toLowerCase());
  for (const name of [...HOP_BY_HOP_HEADERS, ...named]) delete headers[name];
  delete headers["set-cookie"];
  const cookies = [response.getHeader("set-cookie") ?? []]
    .flat()
    .map(String)
    .concat(upstream.headers.getSetCookie?.() ?? []);
  if (cookies.length) Object.assign(headers, { "set-cookie": cookies });
  if (headers.location && upstream.url)
    headers.location = relayedLocation(
      headers.location,
      upstream.url,
      isProxiedPath,
    );
  isolateStoredFile(headers);
  if (encoding || varies)
    headers.vary = varyWith(headers.vary, "Accept-Encoding");
  if (encoding) {
    delete headers["content-length"];
    headers["content-encoding"] = encoding;
    if (headers.etag && !headers.etag.startsWith("W/"))
      headers.etag = `W/${headers.etag}`;
  }
  for (const [name, value] of Object.entries(headers))
    response.setHeader(name, value);
  keepSessionPrivate(response);
  response.writeHead(routerSafeStatus(response.req, response, upstream.status));
}
