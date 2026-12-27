import {
  clearedSession,
  readSession,
  setRequestSession,
} from "./auth/session.mjs";
import { createServerEvent } from "./module-event.mjs";
import { compilePathPattern, PATH_PATTERN_FORMS } from "./path-patterns.mjs";
import { isFunction, isRecord, isString } from "./type-guards.mjs";

const DEFAULT_SIGN_IN_PATH = "/auth";
const DEFAULT_ONBOARDING_PATH = "/onboarding";
/** Without a body limit, a hook gets no request body: the route it runs before reads it. */
const HOOK_ROUTE = Object.freeze({});

/**
 * How long a sealed session is used without the module that owns sign-in
 * confirming it. An older one, or one stamped ahead of this instance's clock,
 * is renewed through `refreshSession` before a request uses it, so a session
 * the backend revoked, at a sign-out for instance, is cleared on every
 * instance within this delay.
 */
export const SESSION_RECONFIRM_AFTER_MS = 5 * 60 * 1000;

/**
 * The pages a signed-out visit reaches when the provider names none: the
 * sign-in page and everything below it, whole segments only (`/auth` exempts
 * `/auth/callback`, never `/authors`), and the onboarding page. Derived from
 * the sign-in path in use, or a custom one would redirect to itself.
 *
 * @param {string} signInPath
 */
function defaultExempt(signInPath) {
  const signIn = signInPath === "/" ? "/" : `${signInPath}/**`;
  return [signIn, DEFAULT_ONBOARDING_PATH].flatMap(
    (pattern) => compilePathPattern(pattern) ?? [],
  );
}

const AUTH_HOOKS = ["refreshSession", "publicSession"];

/**
 * Why an auth hooks registration is ignored, or `undefined`.
 *
 * @param {unknown} auth
 */
export function authRejection(auth) {
  if (!isRecord(auth)) return "it is not an object";
  for (const hook of AUTH_HOOKS)
    if (auth[hook] !== undefined && !isFunction(auth[hook]))
      return `${hook} is not a function`;
  if (
    auth.signInPath !== undefined &&
    (!isString(auth.signInPath) ||
      !compilePathPattern(auth.signInPath) ||
      auth.signInPath.includes("*"))
  )
    return "signInPath is not a page path";
  return exemptionRejection(auth.signInExempt);
}

/** @param {unknown} signInExempt */
function exemptionRejection(signInExempt) {
  if (signInExempt === undefined) return undefined;
  if (!Array.isArray(signInExempt))
    return `signInExempt is not a list of ${PATH_PATTERN_FORMS} patterns`;
  for (const pattern of signInExempt)
    if (!compilePathPattern(pattern))
      return isString(pattern)
        ? `signInExempt holds "${pattern}", which is not ${PATH_PATTERN_FORMS}`
        : "signInExempt holds an entry that is not a string";
  return undefined;
}

/**
 * The page props `user` and `session` of `session`, from the provider's
 * `publicSession`. The server adds the `updatedAt` stamp it wrote itself,
 * which the browser compares to drop a page restored from its cache.
 *
 * @param {NonNullable<import("./module-route-types.mjs").AuthProvider["publicSession"]>} publicSession
 * @param {import("./module-event.mjs").Session | undefined} session
 */
function hookView(publicSession, session) {
  if (!session) return {};
  const view = publicSession(session) ?? {};
  return view.session
    ? { ...view, session: { ...view.session, updatedAt: session.updatedAt } }
    : view;
}

/**
 * The server's session logic for a set of server modules.
 *
 * The session logic the server runs outside any route: renewing a session the
 * backend refused, the session a page carries, and where a signed-out visit
 * goes. The module that owns sign-in provides it through `registerAuth` in its
 * `dms.server.ts`. Without one, a page carries no session and a refused session
 * is not renewed.
 *
 * @param {import("./module-route-types.mjs").AuthProvider | undefined} provider The resolved auth hooks, `undefined` when no module
 *   registers any
 * @param {(id: string) => import("./module-server.mjs").ModuleContext} context `(id) => ({ module, app })`, a module's event context
 * @returns `{ provider, signInPath, isSignInExempt, signInLocation, view,
 *   refresh, reconfirm }`
 */
export function serverAuth(provider, context) {
  const signInPath = provider?.signInPath ?? DEFAULT_SIGN_IN_PATH;
  const exempt = provider?.signInExempt ?? defaultExempt(signInPath);
  const publicSession = provider?.publicSession;
  const refreshSession = provider?.refreshSession;
  /**
   * Renews the request's session through the provider's hook. Returns the new
   * session, which the rest of the request runs with, or `undefined`.
   *
   * @param {import("./request-target.mjs").ServerRequest} request
   * @param {import("node:http").ServerResponse} response
   */
  const refresh = async (request, response) => {
    if (!refreshSession) return undefined;
    const session = readSession(request);
    if (!session) return undefined;
    const event = createServerEvent({
      request,
      response,
      route: HOOK_ROUTE,
      params: {},
      ...context(provider.id),
    });
    const refreshed = (await refreshSession(event, session)) ?? undefined;
    setRequestSession(request, refreshed);
    return refreshed;
  };
  return {
    provider: provider?.id,
    signInPath,
    isSignInExempt: (/** @type {string} */ pathname) =>
      exempt.some((pattern) => pattern.test(pathname)),
    signInLocation: (/** @type {string} */ requestUrl) =>
      `${signInPath}?redirect=${encodeURIComponent(requestUrl)}`,
    view: publicSession
      ? (
          /** @type {import("./module-event.mjs").Session | undefined} */ session,
        ) => hookView(publicSession, session)
      : () => ({}),
    /** Renews the request's session after the backend refused it. */
    refresh,
    /**
     * Renews the request's session when it was written longer ago than
     * `SESSION_RECONFIRM_AFTER_MS`, or stamped ahead of this instance's
     * clock. A renewal that gives no session, or throws, runs the request
     * signed out; without a `refreshSession` hook the session stays. The
     * sign-out route of the module owning sign-in (`signOut: true`) runs
     * with the sealed session when the renewal gives none without clearing
     * it, or throws, the backend being unreachable for instance, so it still
     * revokes the session on the backend. After a renewal that cleared the session, the
     * backend's refusal, it runs signed out too.
     *
     * @param {import("./request-target.mjs").ServerRequest} request
     * @param {import("node:http").ServerResponse} response
     * @param {Pick<import("./module-route-types.mjs").ServerRoute, "id" | "signOut"> | undefined} route
     *   The module route that answers the request, if any
     */
    async reconfirm(request, response, route) {
      const session = readSession(request);
      const age = Date.now() - (session?.updatedAt ?? 0);
      if (
        !refreshSession ||
        !session ||
        (age >= 0 && age <= SESSION_RECONFIRM_AFTER_MS)
      )
        return;
      const renewed = await refresh(request, response).catch(() => undefined);
      if (renewed) return;
      const keepsSealed =
        route?.signOut === true &&
        route.id === provider?.id &&
        !clearedSession(response);
      setRequestSession(request, keepsSealed ? session : undefined);
    },
  };
}
