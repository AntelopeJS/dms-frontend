import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { RequestListener } from "node:http";
import { describe, it, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { writeSession } from "../templates/vue/server/auth/session.mjs";
import { renderWorkerCount } from "../templates/vue/server/render-workers.mjs";
import { responseOf } from "./helpers/http-doubles";
import {
  pageBackend,
  SESSION_SECRET,
  startHeldPages,
  startPages,
} from "./helpers/rendered-pages";
import { backendUrlOf } from "./helpers/standalone-server";

const FAILED_RENDER = /DMS SSR render failed; falling back/g;
const IN_WORKER = /renderer loaded in a worker/g;
const IN_SERVER = /renderer loaded in the server/g;
const STOPPED_WORKER = /DMS render worker stopped/g;
const NOTED = /rendered a noted page/g;
/** What `document` gives for a page the browser renders, and for `/plain`. */
const SHELL = { status: 500, body: undefined };
const RENDERED = { status: 200, body: "rendered" };
/** The five minutes a render worker has to answer, cut to a second. */
const SHORT_ANSWER_TIMEOUT = `data:text/javascript,${encodeURIComponent(`
const wait = globalThis.setTimeout;
globalThis.setTimeout = (run, ms, ...args) => wait(run, ms === 300000 ? 1000 : ms, ...args);
`)}`;

/** Sets `values` in this process's environment until the test ends. */
function setEnvironment(
  context: TestContext,
  values: Record<string, string>,
): void {
  for (const [name, value] of Object.entries(values)) {
    const previous = process.env[name];
    context.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
    process.env[name] = value;
  }
}

/** The headers a visitor's own browser sends, but the cookies. */
function ownHeaders(visitor: number) {
  return {
    referer: `http://dashboard.example/${visitor}`,
    "user-agent": `browser-${visitor}`,
    "x-content-language": `language-${visitor}`,
    "x-dms-ui-visitor": `ui-${visitor}`,
  };
}

/** The cookies of a signed-in visitor, sealed for the backend `DMS_API_BASE_URL` names. */
function ownCookies(visitor: number): string {
  const jar = responseOf();
  writeSession(jar, { accessToken: `token-${visitor}`, persistent: false });
  const session = String(jar.getHeader("set-cookie")).split(";", 1)[0];
  return `${session}; dms_locale=locale-${visitor}`;
}

/** The headers `fetch` adds, and the host, which changes with the port. */
const FETCH_HEADERS = new Set([
  "accept-encoding",
  "accept-language",
  "connection",
  "host",
  "sec-fetch-mode",
  "x-forwarded-host",
]);

/** Answers each read with the headers it came with, the first reads last. */
function echoHeaders(): RequestListener {
  let delay = 100;
  return ({ headers }, response) => {
    const sent = Object.entries(headers).filter(
      ([name]) => !FETCH_HEADERS.has(name),
    );
    const body = JSON.stringify(Object.fromEntries(sent));
    delay = Math.max(0, delay - 5);
    setTimeout(() => response.end(body), delay);
  };
}

void describe("the pages of a production server", () => {
  void it("render in as many workers as DMS_RENDER_WORKERS says when it is a whole number, and in the server otherwise or in development", () => {
    for (const [value, count] of [
      [undefined, 0],
      ["", 0],
      ["0", 0],
      ["1", 1],
      [" 3 ", 3],
      ["-1", 0],
      ["1.5", 0],
      ["two", 0],
    ] as const)
      assert.equal(renderWorkerCount({ DMS_RENDER_WORKERS: value }), count);
    assert.equal(
      renderWorkerCount({ DMS_DEV: "true", DMS_RENDER_WORKERS: "2" }),
      0,
    );
  });

  void it(
    "render in the server, with no worker started, when nothing sets DMS_RENDER_WORKERS",
    { timeout: 30_000 },
    async (context) => {
      const { document, printed } = await startPages(
        context,
        await backendUrlOf(context, pageBackend()),
        { env: { DMS_RENDER_WORKERS: undefined } },
      );
      assert.deepEqual(await document("/plain"), RENDERED);
      await sleep(500);
      await printed(IN_SERVER, 1);
      await printed(IN_WORKER, 0);
    },
  );

  void it(
    "keep no in-app visit, proxied read or refusal waiting while one holds the renderer",
    { timeout: 30_000 },
    async (context) => {
      const { get, document, held, release } = await startHeldPages(context);
      let hasRendered = false;
      const waiting = document("/waits").finally(() => (hasRendered = true));
      await held;
      const inertia = { "x-inertia": "true" };
      const frontendOnly = await get("/auth/custom", inertia);
      assert.match(await frontendOnly.text(), /"isFrontendOnly":true/);
      const refused = await get("/auth/blocked", inertia);
      assert.equal(refused.headers.get("location"), "/suspended");
      assert.equal((await get("/api/items")).status, 200);
      assert.equal(hasRendered, false);
      release();
      assert.deepEqual(await waiting, { status: 200, body: "released" });
    },
  );

  registerReadTests();
  registerReuseTests();
  registerLeaveTests();
  registerFailureTests();
  registerTimeoutTests();
});

function registerReadTests(): void {
  void it(
    "read the backend with the headers and cookies of their own visitor when many render at once, the same in a worker as in the server",
    { timeout: 60_000 },
    async (context) => {
      const backendUrl = await backendUrlOf(
        context,
        pageBackend(echoHeaders()),
      );
      setEnvironment(context, {
        DMS_API_BASE_URL: backendUrl,
        DMS_SESSION_SECRET: SESSION_SECRET,
        DMS_COOKIE_SECURE: "false",
      });
      const visitors = Array.from({ length: 12 }, (_, visitor) => ({
        headers: ownHeaders(visitor),
        cookie: ownCookies(visitor),
        authorization: `Bearer token-${visitor}`,
      }));
      const expected = visitors.map(({ headers, cookie, authorization }) => {
        const read = {
          ...headers,
          accept: "text/html",
          authorization,
          "x-forwarded-for": "127.0.0.1",
          "x-forwarded-proto": "http",
        };
        return {
          status: 200,
          body: { page: authorization, cookies: cookie, reads: [read, read] },
        };
      });
      for (const [workers, thread] of [
        ["0", IN_SERVER],
        ["1", IN_WORKER],
        ["2", IN_WORKER],
      ] as const) {
        const { document, printed } = await startPages(context, backendUrl, {
          env: { DMS_RENDER_WORKERS: workers },
        });
        const rendered = await Promise.all(
          visitors.map(({ headers, cookie }) =>
            document("/visitor", { ...headers, cookie }),
          ),
        );
        assert.deepEqual(rendered, expected, `${workers} workers`);
        await printed(thread, Math.max(1, Number(workers)));
      }
    },
  );

  void it(
    "show nothing of the session that its toJSON hides, in a worker as in the server",
    { timeout: 30_000 },
    async (context) => {
      const backendUrl = await backendUrlOf(context, pageBackend());
      setEnvironment(context, {
        DMS_API_BASE_URL: backendUrl,
        DMS_SESSION_SECRET: SESSION_SECRET,
        DMS_COOKIE_SECURE: "false",
      });
      const cookie = ownCookies(1);
      for (const workers of ["0", "1"]) {
        const { document } = await startPages(context, backendUrl, {
          env: { DMS_RENDER_WORKERS: workers },
        });
        assert.deepEqual(
          await document("/account", { cookie }),
          { status: 200, body: { name: "Ada" } },
          `${workers} workers`,
        );
      }
    },
  );

  void it(
    "read the backend once for all the renders of a request, and again for the next request",
    { timeout: 30_000 },
    async (context) => {
      let calls: string[] = [];
      const answer = pageBackend((request, response) =>
        response.end(JSON.stringify([request.url])),
      );
      const backendUrl = await backendUrlOf(context, (request, response) => {
        calls.push(request.url ?? "");
        answer(request, response);
      });
      for (const workers of ["0", "1"]) {
        const { document, printed } = await startPages(context, backendUrl, {
          env: { DMS_RENDER_WORKERS: workers },
        });
        for (const visit of ["first", "second"]) {
          calls = [];
          assert.deepEqual(await document("/completes-its-query"), {
            status: 200,
            body: {
              url: "/completes-its-query?workspace=1",
              list: ["/api/list"],
              more: ["/api/more"],
            },
          });
          assert.deepEqual(
            calls.filter((path) => path.startsWith("/api/")),
            ["/api/list", "/api/more"],
            `${visit} request, ${workers} workers`,
          );
        }
        await printed(IN_WORKER, Number(workers));
      }
    },
  );
}

function registerReuseTests(): void {
  void it(
    "give a read with hooks once to each of many visitors at once, with its status and its cookies in every render",
    { timeout: 30_000 },
    async (context) => {
      let calls: string[] = [];
      const backendUrl = await backendUrlOf(
        context,
        pageBackend(({ headers }, response) => {
          calls.push(String(headers.authorization));
          response.setHeader("set-cookie", ["a=1", "b=2"]);
          response.end(JSON.stringify(headers.authorization));
        }),
      );
      setEnvironment(context, {
        DMS_API_BASE_URL: backendUrl,
        DMS_SESSION_SECRET: SESSION_SECRET,
        DMS_COOKIE_SECURE: "false",
      });
      const visitors = Array.from({ length: 12 }, (_, visitor) => visitor);
      const tokens = visitors.map((visitor) => `Bearer token-${visitor}`);
      for (const workers of ["0", "1"]) {
        calls = [];
        const { document } = await startPages(context, backendUrl, {
          env: { DMS_RENDER_WORKERS: workers },
        });
        const rendered = await Promise.all(
          visitors.map((visitor) =>
            document("/reads-with-hooks", { cookie: ownCookies(visitor) }),
          ),
        );
        const seen = ["request", 200, ["a=1", "b=2"]];
        assert.deepEqual(
          rendered,
          tokens.map((visitor) => ({ status: 200, body: { visitor, seen } })),
          `${workers} workers`,
        );
        assert.deepEqual(calls.sort(), tokens.toSorted(), `${workers} workers`);
      }
    },
  );

  for (const [path, write] of [
    ["/saves", "a write the second render waited for"],
    ["/saves-late", "a write the first render did not wait for"],
  ])
    void it(
      `read again after ${write}, in a worker as in the server`,
      { timeout: 30_000 },
      async (context) => {
        for (const workers of ["0", "1"]) {
          let item = "old";
          const saved = new EventEmitter();
          const backendUrl = await backendUrlOf(
            context,
            pageBackend(({ method, url }, response) => {
              const answer = () => response.end(JSON.stringify([item]));
              if (url === "/api/saved" && item === "old")
                return saved.once("saved", answer);
              if (method !== "PUT") return answer();
              setTimeout(() => {
                item = "new";
                answer();
                saved.emit("saved");
              }, 300);
            }),
          );
          const { document } = await startPages(context, backendUrl, {
            env: { DMS_RENDER_WORKERS: workers },
          });
          assert.deepEqual(
            await document(path),
            { status: 200, body: ["new"] },
            `${workers} workers`,
          );
        }
      },
    );
}

function registerLeaveTests(): void {
  void it(
    "end their backend read once their visitor left, in a worker as in the server",
    { timeout: 30_000 },
    async (context) => {
      let read: () => void = () => {};
      let endRead: () => void = () => {};
      const backendUrl = await backendUrlOf(
        context,
        pageBackend((_request, response) => {
          response.once("close", () => endRead());
          read();
        }),
      );
      for (const workers of ["0", "1"]) {
        const isRead = new Promise<void>((settle) => (read = settle));
        const hasEnded = new Promise<void>((settle) => (endRead = settle));
        const { document, visit, printed } = await startPages(
          context,
          backendUrl,
          { env: { DMS_RENDER_WORKERS: workers } },
        );
        const leave = visit("/never-ends");
        await isRead;
        leave();
        await hasEnded;
        assert.deepEqual(await document("/plain"), RENDERED);
        await printed(FAILED_RENDER, 0);
      }
    },
  );

  void it(
    "are not rendered when their visitor left while another page held the worker",
    { timeout: 30_000 },
    async (context) => {
      const { document, held, printed, release, visit } =
        await startHeldPages(context);
      const holder = document("/waits");
      await held;
      const leaves = Array.from({ length: 5 }, () => visit("/noted"));
      await sleep(500);
      for (const leave of leaves) leave();
      await sleep(500);
      release();
      assert.deepEqual(await holder, { status: 200, body: "released" });
      assert.deepEqual(await document("/noted"), RENDERED);
      await printed(NOTED, 1);
      await printed(FAILED_RENDER, 0);
    },
  );
}

function registerFailureTests(): void {
  void it(
    "keep the status of an error page whose data no thread can be sent",
    { timeout: 30_000 },
    async (context) => {
      const { document, printed } = await startPages(
        context,
        await backendUrlOf(context, pageBackend()),
      );
      assert.deepEqual(await document("/not-found"), {
        status: 404,
        body: "the page's own 404",
      });
      await printed(IN_WORKER, 1);
    },
  );

  void it(
    "are left to the browser when their render throws, in a worker that goes on",
    { timeout: 30_000 },
    async (context) => {
      const { document, printed } = await startPages(
        context,
        await backendUrlOf(context, pageBackend()),
      );
      assert.deepEqual(await document("/throws"), SHELL);
      assert.deepEqual(await document("/plain"), RENDERED);
      await printed(FAILED_RENDER, 1);
      await printed(IN_WORKER, 1);
    },
  );

  for (const [path, end] of [
    ["/exits", "exits the process"],
    ["/crashes", "throws outside of any render"],
    ["/fills-memory", "runs out of memory"],
  ])
    void it(
      `are left to the browser when a module ${end}, and render again from the next one on`,
      { timeout: 60_000 },
      async (context) => {
        const { document, held, printed } = await startHeldPages(context, {
          env: { NODE_OPTIONS: "--max-old-space-size=128" },
        });
        const other = document("/never-ends");
        await held;
        assert.deepEqual(await document(path), SHELL);
        assert.deepEqual(await other, SHELL);
        assert.deepEqual(await document("/plain"), RENDERED);
        await printed(STOPPED_WORKER, 1);
        await printed(FAILED_RENDER, 2);
        await printed(IN_WORKER, 2);
      },
    );

  for (const [fault, code, loads] of [
    ["throws", 'throw new Error("no renderer");', 1],
    ["exits", "process.exit(1);", 3],
  ] as const)
    void it(
      `are left to the browser, with no renderer started over and over, when the renderer ${fault} as it loads`,
      { timeout: 30_000 },
      async (context) => {
        const { document, get, printed } = await startPages(
          context,
          await backendUrlOf(context, pageBackend()),
          { renderer: code },
        );
        await printed(STOPPED_WORKER, loads > 1 ? 1 : 0);
        assert.deepEqual(await document("/plain"), SHELL);
        const visit = await get("/auth/custom", { "x-inertia": "true" });
        assert.equal(visit.status, 502);
        await sleep(1_000);
        await printed(IN_WORKER, loads);
      },
    );
}

function registerTimeoutTests(): void {
  void it(
    "are left to the browser when one holds the renderer for good, and render again from the next one on",
    { timeout: 30_000 },
    async (context) => {
      const { document, held, printed } = await startHeldPages(context, {
        preload: SHORT_ANSWER_TIMEOUT,
      });
      const holder = document("/spins");
      await held;
      assert.deepEqual(await document("/plain"), SHELL);
      assert.deepEqual(await holder, SHELL);
      assert.deepEqual(await document("/plain"), RENDERED);
      await printed(STOPPED_WORKER, 1);
      await printed(IN_WORKER, 2);
    },
  );

  void it(
    "render again after one held the renderer for good, even when its visitor left",
    { timeout: 30_000 },
    async (context) => {
      const { document, held, printed, visit } = await startHeldPages(context, {
        preload: SHORT_ANSWER_TIMEOUT,
      });
      assert.deepEqual(await document("/plain"), RENDERED);
      const leave = visit("/spins");
      await held;
      await sleep(300);
      leave();
      await printed(STOPPED_WORKER, 1);
      assert.deepEqual(await document("/plain"), RENDERED);
      await printed(IN_WORKER, 2);
    },
  );

  void it(
    "are left to the browser when their own render never ends, without a loss for the others",
    { timeout: 30_000 },
    async (context) => {
      const { document, held, printed } = await startHeldPages(context, {
        preload: SHORT_ANSWER_TIMEOUT,
      });
      const endless = document("/never-ends");
      await held;
      assert.deepEqual(await document("/plain"), RENDERED);
      assert.deepEqual(await endless, SHELL);
      assert.deepEqual(await document("/plain"), RENDERED);
      await printed(IN_WORKER, 1);
    },
  );
}
