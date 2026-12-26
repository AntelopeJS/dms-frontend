import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isObjectLike, isString } from "./type-guards.mjs";

const CLIENT_MANIFEST_PATH = fileURLToPath(
  new URL("../dist/client/.vite/manifest.json", import.meta.url),
);
/** @type {string | undefined} */
let productionAssetVersion;

/**
 * Every document and Inertia payload this server writes carries the visitor's
 * own session: the user, the session, and the page tree their permissions
 * allow. `private` is what keeps a shared cache from ever holding it;
 * `no-cache` keeps the browser's own copy from being reused without asking us
 * first, so a revoked session cannot resurface from disk. We stop short of
 * `no-store`, which would additionally forfeit the back-forward cache on every
 * page of a dashboard people navigate constantly.
 */
export const PRIVATE_CACHE_CONTROL = "private, no-cache";
/** Only the dashboard frames what this server sends; a page's route rule may widen it. */
export const SAME_ORIGIN_FRAMING = "frame-ancestors 'self'";

export function assetVersion() {
  if (process.env.DMS_DEV === "true" || !existsSync(CLIENT_MANIFEST_PATH))
    return "development";
  productionAssetVersion ??= createHash("sha256")
    .update(readFileSync(CLIENT_MANIFEST_PATH))
    .digest("hex");
  return productionAssetVersion;
}

/**
 * The app of the page document, before anything renders in it. No `<` of a
 * value reaches the HTML parser, as in Inertia's own server render: after a
 * `<!--` and a `<script`, the parser would skip the end of this script.
 *
 * @param {InertiaPage} page
 * @returns {string}
 */
export function inertiaAppHtml(page) {
  const serialized = JSON.stringify(page)
    .replaceAll("/", "\\/")
    .replaceAll("<", "\\u003c");
  return `<script data-page="app" type="application/json">${serialized}</script><div id="app"></div>`;
}

/** The one Inertia component every DMS page renders through. */
export const DMS_PAGE_COMPONENT = "DmsDynamicPage";

/**
 * The once props a page declares, by key: the prop each stands for, and when
 * the browser's copy expires (`null`: never).
 *
 * @typedef {Record<string, { prop: string, expiresAt: number | null }>} OnceProps
 */

/**
 * The Inertia page object of a visit.
 *
 * @typedef {{
 *   component: string,
 *   props: Record<string, unknown>,
 *   url: string,
 *   version: string,
 *   onceProps?: OnceProps
 * }} InertiaPage
 */

/**
 * Whether the page has the props the server render needs: the path and the
 * page the backend described. A full visit carries both; the page payload is
 * the backend's JSON, read as the renderer reads it.
 *
 * @param {InertiaPage} page
 * @returns {page is InertiaPage & import("../ssr-renderer.ts").DmsSsrPage}
 */
export function isSsrPage(page) {
  return isString(page.props.path) && isObjectLike(page.props.page);
}

/**
 * @param {string} url
 * @param {Record<string, unknown> | undefined} props
 * @param {string} [version]
 * @param {OnceProps} [onceProps]
 * @returns {InertiaPage}
 */
export function createInertiaPage(
  url,
  props,
  version = assetVersion(),
  onceProps,
) {
  /** @type {InertiaPage} */
  const page = {
    component: DMS_PAGE_COMPONENT,
    props: { ...props, errors: props?.errors ?? {} },
    url,
    version,
  };
  if (onceProps) page.onceProps = onceProps;
  return page;
}

/**
 * @param {import("node:http").IncomingMessage} request
 * @param {string} name
 * @returns {string[]}
 */
function headerList(request, name) {
  return String(request.headers[name] ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/**
 * Which top-level props a request asks for. A full visit asks for all of them.
 * A partial reload (`router.reload({ only, except })`) of the page on screen
 * names them: a nested path selects its top-level prop, which is sent whole,
 * and only a top-level name excludes one.
 *
 * @param {import("node:http").IncomingMessage} request
 * @returns {{ partial: boolean, wants: (prop: string) => boolean }}
 */
export function requestedProps(request) {
  const partial =
    Boolean(request.headers["x-inertia"]) &&
    request.headers["x-inertia-partial-component"] === DMS_PAGE_COMPONENT;
  if (!partial) return { partial, wants: () => true };
  const only = new Set(
    headerList(request, "x-inertia-partial-data").map(
      (path) => path.split(".")[0],
    ),
  );
  const except = new Set(headerList(request, "x-inertia-partial-except"));
  return {
    partial,
    wants: (prop) => (only.size === 0 || only.has(prop)) && !except.has(prop),
  };
}

/**
 * The once props the browser already holds, unexpired, by key.
 *
 * @param {import("node:http").IncomingMessage} request
 */
export function heldOnceProps(request) {
  return new Set(headerList(request, "x-inertia-except-once-props"));
}

/** @param {string} [version] */
export function inertiaHeaders(version = assetVersion()) {
  return {
    "cache-control": PRIVATE_CACHE_CONTROL,
    "content-security-policy": SAME_ORIGIN_FRAMING,
    "content-type": "application/json",
    "x-inertia": "true",
    vary: "X-Inertia",
    "x-inertia-version": version,
  };
}

/**
 * Headers for a rendered document: same cache and framing stance as an
 * Inertia payload.
 */
export function htmlHeaders() {
  return {
    "cache-control": PRIVATE_CACHE_CONTROL,
    "content-security-policy": SAME_ORIGIN_FRAMING,
    "content-type": "text/html",
    vary: "X-Inertia",
  };
}

/**
 * @param {import("node:http").IncomingMessage} request
 * @param {import("node:http").ServerResponse} response
 * @returns {boolean}
 */
export function handleAssetVersionMismatch(request, response) {
  if (
    !request.headers["x-inertia"] ||
    !request.headers["x-inertia-version"] ||
    request.headers["x-inertia-version"] === assetVersion()
  )
    return false;
  response.writeHead(409, {
    vary: "X-Inertia",
    "x-inertia-location": request.url,
    "x-inertia-version": assetVersion(),
  });
  response.end();
  return true;
}

const SITES = ["http://a.invalid", "https://b.invalid"];

/**
 * Whether `location`, read against this site, leads to another origin: the
 * router follows a redirect with its own request, so only one on this site
 * is the router's to follow. Read against two unrelated origins, a location
 * stays on both only when it names no host and no scheme of its own.
 *
 * @param {string} location
 * @returns {boolean}
 */
export function isOffSite(location) {
  try {
    return SITES.some((site) => new URL(location, site).origin !== site);
  } catch {
    return true;
  }
}

/**
 * A page visit: a document or Inertia request, as opposed to an API call.
 *
 * @param {import("node:http").IncomingMessage} request
 * @returns {boolean}
 */
export function isFrontendVisit(request) {
  if (request.method !== "GET") return false;
  return (
    Boolean(request.headers["x-inertia"]) ||
    request.headers.accept?.includes("text/html") === true
  );
}

/**
 * @param {import("node:http").IncomingMessage} request
 * @param {import("node:http").ServerResponse} response
 * @param {string} location
 */
export function redirectFrontendVisit(request, response, location) {
  const vary = { vary: "X-Inertia" };
  if (!request.headers["x-inertia"]) {
    response.writeHead(request.method === "GET" ? 302 : 303, {
      ...vary,
      location,
    });
  } else if (isOffSite(location)) {
    response.writeHead(409, { ...vary, "x-inertia-location": location });
  } else if (location.includes("#") && !request.headers["x-inertia-prefetch"]) {
    response.writeHead(409, { ...vary, "x-inertia-redirect": location });
  } else {
    response.writeHead(request.method === "GET" ? 302 : 303, {
      ...vary,
      location,
    });
  }
  response.end();
}
