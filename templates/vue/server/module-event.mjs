import { backend, json, RequestBodyError } from "./auth/backend.mjs";
import {
  clientIp,
  CROSS_ORIGIN_ERROR,
  isSameOrigin,
  requestHost,
  requestScheme,
} from "./auth/client-ip.mjs";
import {
  clearSealedCookie,
  clearSession,
  readSealedCookie,
  readSession,
  scopedCookieName,
  SESSION_COOKIE,
  setRequestSession,
  writeSealedCookie,
  writeSession,
} from "./auth/session.mjs";
import { renderEmailTemplate } from "./email.mjs";
import {
  isolateStoredFile,
  keepSessionPrivate,
  routerSafeStatus,
} from "./proxy-headers.mjs";
import {
  isBackendUrl,
  relayableCookies,
  relayedLocation,
} from "./proxy-redirects.mjs";
import { backendUrl } from "./request-target.mjs";
import {
  isFunction,
  isNumber,
  isObjectLike,
  isRecord,
  isString,
} from "./type-guards.mjs";
import { pipeWebBody } from "./web-body.mjs";

/** @typedef {import("node:http").IncomingMessage} IncomingMessage */
/** @typedef {import("./request-target.mjs").ServerRequest} ServerRequest */
/** @typedef {import("node:http").ServerResponse} ServerResponse */
/** @typedef {import("../server-module.ts").DmsServerEvent} ServerEvent */
/** @typedef {import("../server-module.ts").DmsSession} Session */
/** @typedef {(session: Session | undefined) => import("../server-module.ts").DmsPublicSession} SessionView */
/**
 * What an event is made from.
 *
 * @typedef {object} EventContext
 * @property {ServerRequest} request
 * @property {ServerResponse} response
 * @property {{ bodyLimit?: number }} route Without a limit, the event has no body and leaves the request's unread
 * @property {Readonly<Record<string, string>>} params
 * @property {{ id: string, options?: unknown, privateOptions?: unknown }} module
 * @property {{ authEstablishEndpoints?: readonly string[] }} [app]
 * @property {SessionView} [view] What a session shows a page
 * @property {string} [authOwner] The module that owns sign-in
 */

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const COOKIE_NAME = /^[A-Za-z0-9_-]{1,64}$/;
/** The sealed cookies of the module that owns sign-in: session, accounts, flows. */
const RESERVED_COOKIE_PREFIX = "dms_";
const BODY_TOO_LARGE = "Request body too large";
const BODY_DROPPED =
  "The request body was dropped: the route answered and stopped reading it";
/** How long the body a route left unread is dropped before its connection closes, as the proxy does. */
const LINGER_MS = 5_000;

/**
 * How far a route is with the body of its request.
 *
 * @typedef {object} BodyState
 * @property {boolean} reading Whether a reader waits for the next chunk
 * @property {boolean} answered Whether the route answered
 * @property {boolean} dropped Whether the rest of the body is dropped
 */

/** @type {WeakMap<IncomingMessage, BodyState>} */
const bodyStates = new WeakMap();

/** @param {IncomingMessage} request */
function requestOrigin(request) {
  try {
    return new URL(`${requestScheme(request)}://${requestHost(request)}`)
      .origin;
  } catch {
    return "http://frontend.local";
  }
}

/** @param {IncomingMessage} request */
function requestHeaders(request) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (name.startsWith(":") || value === undefined) continue;
    for (const entry of [value].flat()) headers.append(name, entry);
  }
  return headers;
}

/**
 * The request body, which fails past `limit` bytes. Nothing is read before the
 * first chunk is asked for, and the request stays open when the reader stops.
 *
 * @param {IncomingMessage} request
 * @param {number} limit
 * @param {BodyState} state
 * @returns {AsyncGenerator<Buffer>}
 */
async function* limitedBody(request, limit, state) {
  if (state.dropped) throw new Error(BODY_DROPPED);
  let size = 0;
  state.reading = true;
  try {
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      size += chunk.byteLength;
      if (size > limit) throw new RequestBodyError(413, BODY_TOO_LARGE);
      state.reading = false;
      if (state.answered) dropIdleBody(request, state);
      yield chunk;
      if (state.dropped) throw new Error(BODY_DROPPED);
      state.reading = true;
    }
  } finally {
    state.reading = false;
    if (state.answered) dropIdleBody(request, state);
  }
}

/**
 * Reads and drops what a route that answered left of the request body: a body
 * left part-read keeps the connection from its next request. A reader still
 * waiting for bytes keeps the body. A client still sending after `LINGER_MS`
 * loses the connection. Never waited for, so that a slow client does not hold
 * back the answer.
 *
 * @param {IncomingMessage} request
 * @param {BodyState} state
 */
function dropIdleBody(request, state) {
  setImmediate(() => {
    if (state.reading || state.dropped) return;
    state.dropped = true;
    request.removeAllListeners("readable");
    request.resume();
    if (request.complete) return;
    setTimeout(() => {
      if (!request.complete) request.socket.destroy();
    }, LINGER_MS).unref();
  });
}

/**
 * @param {ServerRequest} request
 * @param {EventContext["route"]} route
 */
function webRequest(request, route) {
  const url = new URL(request.url, requestOrigin(request));
  const { bodyLimit } = route;
  const hasBody =
    bodyLimit !== undefined && !["GET", "HEAD"].includes(request.method);
  const declaredLength = Number(request.headers["content-length"] ?? 0);
  if (hasBody && declaredLength > bodyLimit)
    throw new RequestBodyError(413, BODY_TOO_LARGE);
  const state = { reading: false, answered: false, dropped: false };
  if (hasBody) bodyStates.set(request, state);
  return new Request(url, {
    method: request.method,
    headers: requestHeaders(request),
    body: hasBody
      ? ReadableStream.from(limitedBody(request, bodyLimit, state))
      : undefined,
    duplex: "half",
  });
}

/**
 * @param {Request} webRequestValue
 * @returns {Promise<unknown>}
 */
async function readJson(webRequestValue) {
  if (!webRequestValue.body) return {};
  /** @type {Uint8Array[]} */
  const chunks = [];
  const reader = webRequestValue.body.getReader();
  for (;;) {
    const read = await reader.read();
    if (read.done) break;
    /** @type {unknown} */
    const chunk = read.value;
    if (!(chunk instanceof Uint8Array))
      throw new RequestBodyError(400, "Invalid request body");
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new RequestBodyError(400, "Invalid request body");
  }
}

/** @param {unknown} name */
function checkedCookieName(name) {
  if (!isString(name) || !COOKIE_NAME.test(name))
    throw new Error(`Invalid cookie name: ${String(name)}`);
  if (scopedCookieName(name) === scopedCookieName(SESSION_COOKIE))
    throw new Error(
      `The ${SESSION_COOKIE} cookie is the session's: use event.session`,
    );
  return name;
}

/**
 * @param {IncomingMessage} request
 * @param {ServerResponse} response
 * @param {SessionView | undefined} view
 * @returns {ServerEvent["session"]}
 */
function sessionAccess(request, response, view) {
  return {
    read: () => readSession(request),
    view: () => view?.(readSession(request)) ?? {},
    write: (session) => writeSession(response, session),
    clear: () => clearSession(response),
    useForRequest: (session) => setRequestSession(request, session),
  };
}

/**
 * The name a module's sealed cookie takes in the jar. The module that owns
 * sign-in (`registerAuth`) names its own, the `dms_*` ones included; any other
 * module's are prefixed with its id and a dot, which no name of the owner's
 * holds, so no module reads or overwrites another's, nor the owner's session
 * and account cookies. The id keeps `[A-Za-z0-9_.-]` and percent-encodes every
 * other UTF-8 byte, `%` included, so two ids never share a prefix; a cookie
 * name holds no dot, so the last dot ends the id.
 *
 * @param {unknown} name
 * @param {string} moduleId
 * @param {string | undefined} authOwner
 */
function moduleCookieName(name, moduleId, authOwner) {
  const checked = checkedCookieName(name);
  if (moduleId === authOwner) return checked;
  if (checked.startsWith(RESERVED_COOKIE_PREFIX))
    throw new Error(
      `The ${RESERVED_COOKIE_PREFIX}* cookies belong to the module that owns sign-in` +
        `${authOwner ? ` (${authOwner})` : ""}: choose another name than ${checked}`,
    );
  const prefix = encodeURIComponent(moduleId).replaceAll(
    /[!'()*~]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${prefix}.${checked}`;
}

/**
 * @param {IncomingMessage} request
 * @param {ServerResponse} response
 * @param {string} moduleId
 * @param {string | undefined} authOwner
 * @returns {ServerEvent["cookies"]}
 */
function cookieAccess(request, response, moduleId, authOwner) {
  const named = (/** @type {unknown} */ name) =>
    moduleCookieName(name, moduleId, authOwner);
  return {
    readSealed: (name, accepts) => {
      const value = readSealedCookie(request, named(name));
      return value !== undefined && accepts(value) ? value : undefined;
    },
    writeSealed: (name, value, options = {}) =>
      writeSealedCookie(
        response,
        named(name),
        value,
        options.maxAge,
        options.path ?? "/",
      ),
    clear: (name, options = {}) =>
      clearSealedCookie(response, named(name), options.path ?? "/"),
  };
}

/** @param {unknown} value */
function frozenCopy(value) {
  return Object.freeze(structuredClone(value ?? {}));
}

/**
 * The event a handler receives.
 *
 * What a module route handler receives and how its answer is written: the Web-
 * standard request, the session, the module's sealed cookies, the backend, and
 * the defaults every route gets once (same-origin on unsafe methods, a body
 * limit, `no-store`). See `server-module.ts` for the types a module reads.
 *
 * @param {EventContext} context `{ request, response, route, params, module, app, view,
 *   authOwner }`, where `module` is `{ id, options, privateOptions }`, `app`
 *   the deployment's read-only data, `view` what a session shows a page and
 *   `authOwner` the id of the module that owns sign-in
 * @returns {ServerEvent}
 */
export function createServerEvent(context) {
  const { request, response, route, params } = context;
  const webRequestValue = webRequest(request, route);
  return {
    backend: (path, init = {}) => backend(path, request, init),
    readJson: () => readJson(webRequestValue),
    request: webRequestValue,
    params: Object.freeze({ ...params }),
    session: sessionAccess(request, response, context.view),
    cookies: cookieAccess(
      request,
      response,
      context.module.id,
      context.authOwner,
    ),
    backendUrl: (/** @type {string} */ path) => backendUrl(path),
    clientIp: () => clientIp(request),
    module: Object.freeze({
      id: context.module.id,
      options: frozenCopy(context.module.options),
      privateOptions: frozenCopy(context.module.privateOptions),
    }),
    renderEmail: (
      /** @type {string} */ template,
      /** @type {Record<string, unknown>} */ props,
      options = {},
    ) => renderEmailTemplate(template, props, options),
    app: Object.freeze({
      authEstablishEndpoints: Object.freeze([
        ...(context.app?.authEstablishEndpoints ?? []),
      ]),
    }),
    url: new URL(webRequestValue.url),
  };
}

/** @param {unknown} value */
function isResponse(value) {
  return (
    value instanceof Response ||
    (isRecord(value) &&
      isNumber(value.status) &&
      isObjectLike(value.headers) &&
      isFunction(value.headers.get) &&
      "body" in value)
  );
}

/**
 * @param {unknown} result What a handler answered: any value, of which only
 *   `isResponse` looks
 * @returns {Response}
 */
function asResponse(result) {
  if (isResponse(result))
    // SAFETY: `isResponse` accepts a `Response` of this realm or of another one (another copy of undici) by its `status`, `headers.get` and `body`; an answer that only mimics those members is read as a `Response` too, as it was before this assertion.
    return /** @type {Response} */ (result);
  if (result === undefined || result === null)
    return new Response(null, { status: 204 });
  return Response.json(result);
}

/**
 * Writes a handler's answer. The cookies the event wrote are already on the
 * Node response; those of a returned `Response` are added to them. A backend
 * answer the handler relays goes out as the proxy relays one: its `Location`
 * on the frontend's origin when the frontend proxies its path, no cookie of
 * another site its fetch reached. Any answer the handler fetched, from the
 * storage a backend link redirects to as well, has its file kept apart from the
 * dashboard.
 *
 * @param {ServerRequest} request
 * @param {ServerResponse} response
 * @param {unknown} result
 * @param {(path: string) => boolean} isProxiedPath
 */
async function writeServerResponse(request, response, result, isProxiedPath) {
  const answer = asResponse(result);
  const cookies = [response.getHeader("set-cookie") ?? []]
    .flat()
    .map(String)
    .concat(relayableCookies(answer));
  /** @type {Record<string, string>} */
  const headers = {};
  answer.headers.forEach((value, name) => {
    if (name === "set-cookie") return;
    headers[name] =
      name === "location" && isBackendUrl(answer.url)
        ? relayedLocation(value, answer.url, isProxiedPath)
        : value;
  });
  if (answer.url) isolateStoredFile(headers);
  for (const [name, value] of Object.entries(headers))
    response.setHeader(name, value);
  if (cookies.length) response.setHeader("set-cookie", cookies);
  keepSessionPrivate(response);
  const status = routerSafeStatus(request, response, answer.status);
  response.writeHead(
    status,
    status === answer.status ? answer.statusText || undefined : undefined,
  );
  if (!answer.body || request.method === "HEAD") {
    await answer.body?.cancel();
    response.end();
    return;
  }
  await pipeWebBody(answer.body, response);
}

/**
 * Answers a request with the module route it reached. The route's defaults
 * apply first: a request with a state-changing method needs the frontend's
 * own `Origin` unless the route says otherwise, and no cache keeps the answer
 * unless the handler states a rule. An error the handler lets through reaches
 * the server's error handling with that rule and the cookies written so far.
 *
 * @param {Omit<EventContext, "route"> & { route: import("./module-route-types.mjs").ServerRoute, isProxiedPath: (path: string) => boolean }} context See `createServerEvent`, plus `isProxiedPath(pathname)`:
 *   whether the frontend sends that path to the backend
 */
export async function answerModuleRoute(context) {
  const { request, response, route } = context;
  response.setHeader("cache-control", "no-store");
  if (
    route.sameOrigin &&
    !SAFE_METHODS.has(request.method) &&
    !isSameOrigin(request)
  ) {
    json(response, 403, CROSS_ORIGIN_ERROR);
    return;
  }
  const event = createServerEvent(context);
  try {
    const result = await route.handler(event);
    await writeServerResponse(request, response, result, context.isProxiedPath);
  } finally {
    const state = bodyStates.get(request);
    if (state) {
      state.answered = true;
      dropIdleBody(request, state);
    }
  }
}
