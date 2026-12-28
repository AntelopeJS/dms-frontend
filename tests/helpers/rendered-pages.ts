import assert from "node:assert/strict";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import type { RequestListener } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { parseJson } from "./json";
import {
  backendUrlOf,
  startServer,
  type ServerSetup,
} from "./standalone-server";

export const SESSION_SECRET = "a-test-only-session-secret-of-32-characters";
/** Longer than any answer takes, shorter than a test's limit. */
const ANSWER_LIMIT_MS = 8_000;

/** The start of every built renderer: it prints the thread that loads it. */
const RENDERER_LOADS = `
import { isMainThread } from "node:worker_threads";
console.log("renderer loaded in " + (isMainThread ? "the server" : "a worker"));
`;

/** A built renderer whose pages do what a module's code can do to the thread that renders them. */
const RENDERER = `
import { existsSync } from "node:fs";

const html = (body, more) => ({ body: "<main>" + JSON.stringify(body) + "</main>", head: { headTags: "", htmlAttrs: "", bodyAttrs: "" }, overlays: "", modules: [], ...more });
const pages = {
  "/plain": () => html("rendered"),
  "/noted": () => { console.log("rendered a noted page"); return html("rendered"); },
  "/throws": () => { throw new Error("a component threw"); },
  "/exits": () => process.exit(3),
  "/crashes": () => new Promise(() => { setTimeout(() => { throw new Error("a timer threw"); }); }),
  "/fills-memory": () => { const kept = []; for (;;) kept.push(new Array(1e6).fill({})); },
  "/spins": async (page, read) => { await read("/api/held"); for (;;); },
  "/never-ends": async (page, read) => { await read("/api/held"); await new Promise(() => {}); },
  "/not-found": () => html("the page's own 404", { error: { statusCode: 404, data: () => "a function" } }),
  "/waits": async (page, read) => {
    await read("/api/held");
    while (!existsSync(process.env.TEST_RELEASE));
    return html("released");
  },
  "/account": (page) => html(page.props.user),
  "/visitor": async (page, read, cookies) => {
    const reads = [await read("/api/visitor"), await read("/api/visitor", { headers: { "x-dms-ui-forged": "1" } })];
    return html({ page: page.props.page.visitor, cookies, reads });
  },
  "/completes-its-query": async (page, read) => {
    const list = await read("/api/list");
    list.push("changed by the render that read it");
    if (!page.url.includes("?")) return html("", { redirect: page.url + "?workspace=1" });
    return html({ url: page.url, list: await read("/api/list"), more: await read("/api/more") });
  },
  "/reads-with-hooks": async (page, read) => {
    const seen = [];
    const visitor = await read("/api/visitor", {
      onRequest: ({ options }) => { options.headers.set("x-hook", "set"); seen.push("request"); },
      onResponse: ({ response }) => { seen.push(response.status, response.headers.getSetCookie()); },
    });
    if (!page.url.includes("?")) return html("", { redirect: page.url + "?workspace=1" });
    return html({ visitor, seen });
  },
  "/saves": async (page, read) => {
    const item = await read("/api/item");
    if (page.url === "/saves") return html("", { redirect: "/saves?render=2" });
    if (page.url === "/saves?render=3") return html(item);
    await read("/api/item", { method: "PUT" });
    return html("", { redirect: "/saves?render=3" });
  },
  "/saves-late": async (page, read) => {
    const item = await read("/api/item");
    if (page.url === "/saves-late?render=3") return html(item);
    if (page.url === "/saves-late?render=2") {
      await read("/api/saved");
      return html("", { redirect: "/saves-late?render=3" });
    }
    void read("/api/item", { method: "PUT", onRequest: () => new Promise((settle) => setTimeout(settle, 100)) });
    return html("", { redirect: "/saves-late?render=2" });
  },
};

export function renderDmsPage(page, read, cookies, gone) {
  const left = new Promise((_, reject) => gone?.addEventListener("abort", () => reject(gone.reason)));
  return Promise.race([left, pages[page.props.path](page, read, cookies)]);
}
export function frontendRoutes() {
  return { pages: new Set(["auth/custom"]), accessRedirects: new Map([["errors.workspace.blocked", "/suspended"]]) };
}
export function registerDmsIconCollections() {}
`;

/** A built server module whose public session hides a field from the pages with a `toJSON`. */
const SERVER_MODULES = `
class Account {
  name = "Ada";
  passwordHash = "hidden";
  toJSON() { return { name: this.name }; }
}
const setup = (server) => server.registerAuth({ publicSession: () => ({ user: new Account() }) });
export const serverModules = [{ id: "sign-in", setup }];
`;

/** A built workspace in a directory of its own, removed once the test's server stopped. */
function builtWorkspace(context: TestContext, renderer = RENDERER): string {
  const root = mkdtempSync(join(tmpdir(), "dms-standalone-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync("templates/vue", root, { recursive: true });
  writeFileSync(join(root, "package.json"), '{"type":"module"}');
  symlinkSync(resolve("node_modules"), join(root, "node_modules"), "junction");
  mkdirSync(join(root, "dist/ssr"), { recursive: true });
  mkdirSync(join(root, "dist/server-modules"));
  writeFileSync(
    join(root, "dist/server-modules/server-modules.generated.js"),
    SERVER_MODULES,
  );
  writeFileSync(
    join(root, "dist/ssr/ssr-renderer.js"),
    `${RENDERER_LOADS}${renderer}`,
  );
  return root;
}

/** A backend with a page at every path but `/auth/custom`, which only the frontend has, and `/auth/blocked`, which it refuses. */
export function pageBackend(
  answerRead: RequestListener = (_request, response) => response.end("{}"),
): RequestListener {
  return (request, response) => {
    const url = new URL(request.url ?? "/", "http://backend");
    response.setHeader("content-type", "application/json");
    if (url.pathname !== "/dms/page") return answerRead(request, response);
    const path = url.searchParams.get("path");
    if (path === "/auth/custom") response.statusCode = 404;
    if (path === "/auth/blocked") response.statusCode = 403;
    response.end(
      JSON.stringify({
        message: "errors.workspace.blocked",
        visitor: request.headers.authorization,
        route: { hasAccess: true, publicAccess: true },
        layout: {},
      }),
    );
  };
}

/** Starts the server of a built workspace with one render worker, and the pages of `RENDERER`, unless given others. */
export async function startPages(
  context: TestContext,
  backendUrl: string,
  { renderer, ...setup }: ServerSetup & { renderer?: string } = {},
) {
  const workspace = builtWorkspace(context, renderer);
  const release = join(workspace, "release");
  const started = await startServer(context, backendUrl, {
    script: join(workspace, "server.mjs"),
    ...setup,
    env: {
      DMS_SESSION_SECRET: SESSION_SECRET,
      DMS_COOKIE_SECURE: "false",
      DMS_BACKEND_PROXIES: '[{"path":"/api/**"}]',
      TEST_RELEASE: release,
      DMS_RENDER_WORKERS: "1",
      ...setup.env,
    },
  });
  const get = (
    path: string,
    headers: Record<string, string> = {},
    signal = AbortSignal.timeout(ANSWER_LIMIT_MS),
  ) =>
    fetch(`http://127.0.0.1:${started.port}${path}`, {
      headers: { accept: "text/html", ...headers },
      redirect: "manual",
      signal,
    });
  return {
    ...started,
    get,
    /** The status of a document and what its page rendered, nothing for a client-rendered shell. */
    document: async (path: string, headers?: Record<string, string>) => {
      const response = await get(path, headers);
      const html = await response.text();
      const [, body] = html.match(/<main>(.*?)<\/main>/) ?? [];
      if (body === undefined) assert.match(html, /<div id="app"><\/div>/);
      return {
        status: response.status,
        body: body === undefined ? undefined : parseJson(body),
      };
    },
    /** Asks a document for a visitor who leaves once the function it returns is called. */
    visit: (path: string) => {
      const visitor = new AbortController();
      get(path, {}, visitor.signal).catch(() => {});
      return () => visitor.abort();
    },
    release: () => writeFileSync(release, ""),
    /** Checks how many times the server printed `pattern`, once what it prints had time to arrive. */
    printed: async (pattern: RegExp, times: number) => {
      const count = () =>
        `${started.output.stdout}${started.output.stderr}`.match(pattern)
          ?.length ?? 0;
      for (let tries = 0; count() < times && tries < 40; tries++)
        await sleep(50);
      assert.equal(count(), times, String(pattern));
    },
  };
}

/** Starts a server whose renderer tells, through the read it makes first, that a page holds it. */
export async function startHeldPages(
  context: TestContext,
  setup?: ServerSetup,
) {
  let hold: () => void = () => {};
  const held = new Promise<void>((settle) => (hold = settle));
  const backendUrl = await backendUrlOf(
    context,
    pageBackend((request, response) => {
      if (request.url === "/api/held") hold();
      response.end("{}");
    }),
  );
  return { ...(await startPages(context, backendUrl, setup)), held };
}
