import { router as inertiaRouter, usePage } from "@inertiajs/vue3";
import { computed, watch } from "vue";
import {
  type DmsFrontendRuntime,
  type DmsInertiaPage,
  type DmsMiddleware,
  type DmsMiddlewareResult,
} from "./module-registration";
import {
  type DmsNavigationOptions,
  type DmsRoute,
  type DmsRouter,
  type RouteLocationRaw,
} from "./types";
import { registry, runtimeContexts, useDmsRuntime } from "./state";

/** A path segment decoded, or as the URL writes it when it cannot be: `100%`. */
function decodedSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function extractRouteParams(
  pattern: string | undefined,
  path: string,
): Record<string, string> {
  if (!pattern) return {};
  const patternSegments = pattern.split("/").filter(Boolean);
  const pathSegments = path.split("/").filter(Boolean);
  if (patternSegments.length !== pathSegments.length) return {};
  const params: Record<string, string> = {};
  const matches = patternSegments.every((segment, index) => {
    if (!segment.startsWith(":"))
      return [segment, encodeURI(segment)].includes(pathSegments[index]);
    params[segment.slice(1)] = decodedSegment(pathSegments[index] ?? "");
    return true;
  });
  return matches ? params : {};
}

function parseRoute(runtime: DmsFrontendRuntime, url: string): DmsRoute {
  const parsed = new URL(url, currentUrl(runtime));
  return {
    name: parsed.pathname,
    fullPath: `${parsed.pathname}${parsed.search}${parsed.hash}`,
    path: parsed.pathname,
    query: Object.fromEntries(parsed.searchParams),
    params: extractRouteParams(runtime.currentRoutePattern, parsed.pathname),
    meta: {},
    matched: [{}],
  };
}

function hasSameEntries(
  left: Record<string, string>,
  right: Record<string, string>,
): boolean {
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && right[key] === left[key])
  );
}

/**
 * Follows the route to a URL. Every parse builds a new query, params and
 * matched: assigning them as they come would re-run each watcher of the route
 * on every call of useDmsRoute, though the URL did not change. They are only
 * replaced when their content did. The meta is the page's, not the URL's: a
 * page declares it, then reads its route, and the middleware the meta
 * selected must still find it.
 */
export function updateRoute(runtime: DmsFrontendRuntime, url: string): void {
  const {
    meta: _pageMeta,
    query,
    params,
    matched,
    ...location
  } = parseRoute(runtime, url);
  const route = runtime.route;
  if (!hasSameEntries(query, route.query)) route.query = query;
  if (!hasSameEntries(params, route.params)) route.params = params;
  if (matched.length !== route.matched.length) route.matched = matched;
  Object.assign(route, location);
}

const URL_BASE = "http://frontend.local";

/**
 * The URL the browser shows: it may be ahead of the route, which follows
 * Inertia's page, when a component wrote it in place (history.replaceState).
 */
export function currentUrl(runtime: DmsFrontendRuntime): string {
  if (runtime.isServer || typeof window === "undefined")
    return new URL(runtime.route.fullPath, URL_BASE).href;
  return window.location.href;
}

/**
 * One spelling per URL: `a b`, `a+b` and `a%20b` are the same query, as are
 * `:` and `%3A`. The origin is kept, so a URL of another site never matches
 * the current one, whatever its path.
 */
function normalizeUrl(url: string, base: string): string {
  const parsed = new URL(url, base);
  const search = parsed.searchParams.toString();
  return `${parsed.origin}${parsed.pathname}${search ? `?${search}` : ""}${parsed.hash}`;
}

function isUrlShown(runtime: DmsFrontendRuntime, url: string): boolean {
  const current = currentUrl(runtime);
  return normalizeUrl(url, current) === normalizeUrl(current, current);
}

/**
 * Where a link leads: this site's router, the browser (a page, mail or call
 * address of another site), or nowhere (a scheme that runs code, a URL the
 * browser cannot read).
 */
type DmsLinkDestination = "router" | "browser" | "refused";

const BROWSER_SCHEMES = new Set(["http:", "https:", "mailto:", "tel:"]);

/**
 * Where `href` leads from the page at `base`, read with the browser's own URL
 * parser: tabs and newlines are dropped, and `//host`, `/\host` and `\\host`
 * name another site like `https://host` does. A blob of this site is a file
 * the browser opens, not a page the router can ask for.
 */
export function linkDestination(
  href: string,
  base: string,
): DmsLinkDestination {
  if (!URL.canParse(href, base)) return "refused";
  const url = new URL(href, base);
  if (url.origin === new URL(base).origin)
    return url.protocol === "blob:" ? "browser" : "router";
  return BROWSER_SCHEMES.has(url.protocol) ? "browser" : "refused";
}

/**
 * Keeps Inertia's router on this site, whoever calls it (a link, a prefetch
 * on hover, a module, a server's redirect): a visit or prefetch of another
 * origin is cancelled before any request, and nothing loads in its place;
 * DmsLink and `visit` hand another site to the browser. Returns the function
 * that removes the guard.
 */
export function keepDmsRouterOnSite(): () => void {
  return inertiaRouter.on(
    "before",
    (event) =>
      linkDestination(event.detail.visit.url.href, window.location.href) ===
      "router",
  );
}

function isLocationUrl(to: RouteLocationRaw): to is string {
  return typeof to === "string";
}

export function locationToUrl(
  runtime: DmsFrontendRuntime,
  to: RouteLocationRaw,
): string {
  if (isLocationUrl(to)) return to;
  const origin =
    typeof window === "undefined"
      ? "http://frontend.local"
      : window.location.origin;
  const parsed = new URL(to.path ?? runtime.route.path, origin);
  if (to.query !== undefined) {
    parsed.search = Object.entries(to.query)
      .flatMap(([key, value]) =>
        (Array.isArray(value) ? value : [value])
          .filter((item) => item !== undefined)
          .map((item) =>
            item === null
              ? encodeURIComponent(key)
              : `${encodeURIComponent(key)}=${encodeURIComponent(String(item))}`,
          ),
      )
      .join("&");
  }
  parsed.hash = to.hash ?? "";
  const path = `${parsed.pathname}${parsed.search}${parsed.hash}`;
  return path.startsWith("//") ? `/.${path}` : path;
}

/**
 * Runs the middlewares a route selects and answers the first result that is
 * not `undefined`. A group of parallel middlewares starts together; its
 * results apply in order, as a sequence's would.
 */
export async function runMiddleware(
  runtime: DmsFrontendRuntime,
  to: DmsRoute,
): Promise<DmsMiddlewareResult> {
  const declared: unknown[] = Array.isArray(to.meta.middleware)
    ? to.meta.middleware
    : [];
  const metadataNames = Object.keys(to.meta).filter((name) => to.meta[name]);
  const declaredHandlers = [...declared, ...metadataNames]
    .map((name) => registry.namedMiddleware.get(String(name)))
    .filter((handler): handler is DmsMiddleware => !!handler);
  const run = (handler: DmsMiddleware) => {
    const runWithContext = runtimeContexts.get(runtime);
    return Promise.resolve(
      runWithContext
        ? runWithContext(() => handler(to, runtime.route))
        : handler(to, runtime.route),
    );
  };
  for (const group of middlewareGroups([
    ...registry.middleware,
    ...declaredHandlers,
  ])) {
    const results = await Promise.all(group.map(run));
    const result = results.find((value) => value !== undefined);
    if (result !== undefined) return result;
  }
}

/** The middlewares in order, each run of parallel ones as one group. */
function middlewareGroups(handlers: DmsMiddleware[]): DmsMiddleware[][] {
  const groups: DmsMiddleware[][] = [];
  for (const handler of handlers) {
    const last = groups.at(-1);
    const parallel = registry.parallelMiddleware.has(handler);
    if (parallel && last && registry.parallelMiddleware.has(last[0]))
      last.push(handler);
    else groups.push([handler]);
  }
  return groups;
}

/**
 * What only a request to the server can honour: a client-side visit sends
 * none and has none of these events.
 */
const SERVER_VISIT_OPTIONS = [
  "async",
  "component",
  "data",
  "except",
  "headers",
  "method",
  "onBefore",
  "onCancel",
  "onCancelToken",
  "onProgress",
  "onStart",
  "only",
  "preserveUrl",
  "queryStringArrayFormat",
] as const satisfies readonly (keyof DmsNavigationOptions)[];

/**
 * Whether a visit to another query or hash of the page on screen can stay in
 * the browser. The page props depend on the path alone: the server would
 * answer with the same page, the site layout included. An error page is left
 * through the server, which renders the page in its place.
 */
function staysOnPage(
  runtime: DmsFrontendRuntime,
  options: DmsNavigationOptions,
): boolean {
  return (
    !runtime.pageKey?.startsWith("error:") &&
    runtime.currentError.value === null &&
    SERVER_VISIT_OPTIONS.every((name) => options[name] === undefined)
  );
}

/**
 * An Inertia client-side visit: the URL and the history entry change, the
 * page keeps its props, and no request is made.
 */
function visitInBrowser(
  url: string,
  options: DmsNavigationOptions,
): Promise<void> {
  return new Promise<void>((resolve) => {
    const clientVisit: Parameters<typeof inertiaRouter.push>[0] = {
      url,
      preserveScroll: options.preserveScroll ?? true,
      preserveState: options.preserveState ?? true,
      viewTransition: options.viewTransition,
      onSuccess: options.onSuccess,
      onError: options.onError,
      onFinish: (visit) => {
        // SAFETY: `onFinish` is declared by Inertia for its own visit type, which the router does not expose, so the callback is called with the visit it is handed.
        (options.onFinish as typeof clientVisit.onFinish)?.(visit);
        resolve();
      },
    };
    if (options.replace) inertiaRouter.replace(clientVisit);
    else inertiaRouter.push(clientVisit);
  });
}

/** The redirects one navigation follows, as many as browsers do for a request. */
const MAX_REDIRECTS = 20;

/**
 * Like Vue Router, a navigation that only changes the query or hash keeps the
 * page mounted: without preserveState, Inertia remounts the page component on
 * every visit and its local state (open tabs, selection, inputs) is lost.
 * Another site ({@link linkDestination}) is loaded by the browser, or by the
 * server's redirect, without running the middlewares; a URL that leads
 * nowhere is not followed. One asked for while the middlewares of another run
 * takes its place. The URL on screen is asked of the server again, so its
 * props follow a session another tab changed; with a hash, it only scrolls.
 */
export async function visit(
  runtime: DmsFrontendRuntime,
  to: RouteLocationRaw,
  options: DmsNavigationOptions = {},
  redirects = 0,
): Promise<void> {
  const given = locationToUrl(runtime, to);
  const url = /^[?#]/.test(given) ? parseRoute(runtime, given).fullPath : given;
  const destination = linkDestination(url, currentUrl(runtime));
  if (destination === "refused") return;
  const navigation = ++runtime.navigations;
  if (destination === "browser") {
    if (runtime.isServer) runtime.serverRedirect = url;
    else window.location[options.replace ? "replace" : "assign"](url);
    return;
  }
  const target = parseRoute(runtime, url);
  const result = await runMiddleware(runtime, target);
  if (result === false || navigation !== runtime.navigations) return;
  if (result !== undefined) {
    if (redirects === MAX_REDIRECTS)
      throw new Error(
        `Too many middleware redirects, the last one from ${url}`,
      );
    return visit(runtime, result, options, redirects + 1);
  }
  if (runtime.isServer) {
    runtime.serverRedirect = url;
    return;
  }
  const samePath = target.path === runtime.route.path;
  const reloads = isUrlShown(runtime, url) && !target.fullPath.includes("#");
  if (samePath && !reloads && staysOnPage(runtime, options)) {
    await visitInBrowser(url, options);
    return;
  }
  await new Promise<void>((resolve) => {
    let starts = false;
    const stopListening = inertiaRouter.on("before", (event) => {
      starts = !event.defaultPrevented;
    });
    inertiaRouter.visit(url, {
      ...options,
      preserveState: options.preserveState ?? samePath,
      preserveScroll: options.preserveScroll ?? samePath,
      onFinish: (completedVisit) => {
        options.onFinish?.(completedVisit);
        resolve();
      },
    });
    stopListening();
    if (!starts) resolve();
  });
}

/**
 * The route of the page on screen. A server render answers one request, whose
 * URL the runtime was given with its page, and never changes it. Inertia's
 * page is one ref for the whole process, written by each render as it starts:
 * after an await it may hold another request's URL, and while the plugins set
 * up, the previous one's. The browser's plugins set up before Inertia has a
 * page: until then the runtime's route is the initial page's.
 */
export function useDmsRoute(pattern?: string): DmsRoute {
  const runtime = useDmsRuntime();
  if (pattern !== undefined) runtime.currentRoutePattern = pattern;
  if (runtime.isServer) {
    updateRoute(runtime, runtime.route.fullPath);
    return runtime.route;
  }
  const page = usePage();
  if (page.url !== undefined) updateRoute(runtime, page.url);
  watch(
    () => page.url,
    (url) => updateRoute(runtime, url),
  );
  return runtime.route;
}

/**
 * Inertia's page, as `usePage()` returns it, for the request being rendered.
 * Inertia keeps a single page for the whole process, written by each server
 * render as it starts: read after an await, it may be another request's. Nuxt
 * UI's Link and route stub read this one instead (see `ui-inertia-page.mjs`).
 */
export function useDmsInertiaPage(): DmsInertiaPage {
  const runtime = useDmsRuntime();
  if (runtime.isServer && runtime.inertiaPage) return runtime.inertiaPage;
  return usePage();
}

export function useDmsRouter(): DmsRouter {
  const runtime = useDmsRuntime();
  const navigate = (to: RouteLocationRaw, options?: DmsNavigationOptions) =>
    isUrlShown(runtime, locationToUrl(runtime, to))
      ? Promise.resolve()
      : visit(runtime, to, options);
  return {
    currentRoute: computed(() => runtime.route),
    push: navigate,
    replace: (to, options) => navigate(to, { ...options, replace: true }),
    back: () => window.history.back(),
  };
}

export function navigateDms(
  to: RouteLocationRaw,
  options?: DmsNavigationOptions,
): Promise<void> {
  return visit(useDmsRuntime(), to, options);
}
