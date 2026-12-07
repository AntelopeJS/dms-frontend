import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { after, before, beforeEach, describe, it } from "node:test";
import { isOffSite } from "../templates/vue/server/inertia.mjs";
import { relayedLocation } from "../templates/vue/server/proxy-redirects.mjs";
import "./fixtures/dms-backend-proxies.mts";
import { addressOf } from "./helpers/net";

const ENVIRONMENT = [
  "DMS_API_BASE_URL",
  "DMS_PUBLIC_ENDPOINTS",
  "DMS_SESSION_SECRET",
] as const;
const REDIRECT_STATUSES = [302, 303, 307] as const;
const BACKEND_COOKIE = "backend=1; Path=/";
/** Backend paths the renderer's icon endpoint answers before any proxy. */
const ICON_URLS = ["/api/_dms/icons", "/api/_dms/icons/lucide.json?icons=x"];
/** A URL the backend serves itself, on a path no proxy covers. */
const UNPROXIED_URL = "/exports/report.pdf?token=signed";
const ROUTER_VISIT = { "x-inertia": "true" };

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = addressOf(server);
  return `http://127.0.0.1:${address.port}`;
}

interface RedirectState {
  thirdPartyCalls: number;
  thirdPartyUrl: string;
  backendUrl: string;
  frontendUrl: string;
}

type Visit = (path: string, init?: RequestInit) => Promise<Response>;

function registerProxiedRedirectTests(
  state: RedirectState,
  visit: Visit,
): void {
  void describe("through a backend proxy", () => {
    for (const status of REDIRECT_STATUSES) {
      void it(`relays a ${status} to another site as the backend sent it`, async () => {
        const method = status === 307 ? "POST" : "GET";
        const response = await visit(`/api/maps?status=${status}`, {
          method,
          headers: { origin: state.frontendUrl },
          body: method === "POST" ? "{}" : undefined,
        });
        assert.equal(response.status, status);
        assert.equal(
          response.headers.get("location"),
          `${state.thirdPartyUrl}/maps/place?q=1`,
        );
        assert.deepEqual(response.headers.getSetCookie(), [BACKEND_COOKIE]);
        assert.doesNotMatch(await response.text(), /third party/);
        assert.equal(state.thirdPartyCalls, 0);
      });

      void it(`relays a ${status} on the backend's origin as a path on the frontend's`, async () => {
        const response = await visit(`/api/internal?status=${status}`);
        assert.equal(response.status, status);
        assert.equal(
          response.headers.get("location"),
          "/api/target?from=internal#top",
        );
        assert.deepEqual(response.headers.getSetCookie(), [BACKEND_COOKIE]);
      });
    }

    void it("hands a router visit's redirect off the site to the browser", async () => {
      for (const [path, location] of [
        ["/api/maps", `${state.thirdPartyUrl}/maps/place?q=1`],
        ["/api/unproxied", `${state.backendUrl}${UNPROXIED_URL}`],
      ]) {
        const response = await visit(path, { headers: ROUTER_VISIT });
        assert.equal(response.status, 409);
        assert.equal(response.headers.get("x-inertia-location"), location);
        assert.equal(response.headers.get("location"), null);
        assert.deepEqual(response.headers.getSetCookie(), [BACKEND_COOKIE]);
      }
      assert.equal(state.thirdPartyCalls, 0);
    });

    void it("relays a router visit's redirect on the site as it is", async () => {
      const response = await visit("/api/internal", { headers: ROUTER_VISIT });
      assert.equal(response.status, 302);
      assert.equal(
        response.headers.get("location"),
        "/api/target?from=internal#top",
      );
      assert.equal(response.headers.get("x-inertia-location"), null);
    });

    void it("tells caches a relayed redirect depends on the router's header", async () => {
      const response = await visit("/api/maps");
      assert.equal(response.status, 302);
      assert.match(response.headers.get("vary") ?? "", /\bX-Inertia\b/i);
    });

    void it("relays a relative Location, which already names the frontend's path", async () => {
      const response = await visit("/api/relative");
      assert.equal(response.status, 302);
      assert.equal(
        new URL(
          response.headers.get("location") ?? "",
          `${state.frontendUrl}/api/x`,
        ).href,
        `${state.frontendUrl}/api/target?from=relative`,
      );
    });

    void it("keeps a backend path the frontend does not proxy on the backend", async () => {
      const response = await visit("/api/unproxied");
      assert.equal(response.status, 302);
      assert.equal(
        response.headers.get("location"),
        `${state.backendUrl}${UNPROXIED_URL}`,
      );
    });

    void it("keeps a backend path the renderer answers first on the backend", async () => {
      for (const path of ICON_URLS) {
        const response = await visit(
          `/api/to-icons?to=${encodeURIComponent(path)}`,
        );
        assert.equal(response.status, 302);
        assert.equal(
          response.headers.get("location"),
          `${state.backendUrl}${path}`,
        );
      }
    });

    void it("never turns a backend path that starts with // into another host", async () => {
      const response = await visit("/api/climbing");
      const location = new URL(
        response.headers.get("location") ?? "",
        state.frontendUrl,
      );
      assert.equal(location.origin, state.backendUrl);
      assert.equal(location.pathname, "//elsewhere.test/x");
    });

    void it("leaves an answer that is no redirect as it was", async () => {
      const response = await visit("/api/target");
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("location"), null);
      assert.deepEqual(await response.json(), { reached: "/api/target" });
    });
  });
}

function registerModuleRouterVisitTests(
  state: RedirectState,
  servedUrl: () => string | undefined,
): void {
  const routerVisit = (path: string) =>
    fetch(`${servedUrl()}${path}`, {
      redirect: "manual",
      headers: ROUTER_VISIT,
    });

  void it("hands a router visit's redirect off the site to the browser", async () => {
    const response = await routerVisit("/api/_relay/own");
    assert.equal(response.status, 409);
    assert.equal(
      response.headers.get("x-inertia-location"),
      `${state.backendUrl}/api/target`,
    );
    assert.equal(response.headers.get("location"), null);
  });

  void it("relays a router visit's redirect on the site as it is", async () => {
    const response = await routerVisit("/api/_relay/raw");
    assert.equal(response.status, 303);
    assert.equal(
      response.headers.get("location"),
      "/api/target?from=internal#top",
    );
  });
}

function registerModuleRouteTests(state: RedirectState): void {
  void describe("from a module route", () => {
    let served:
      | Awaited<
          ReturnType<
            typeof import("../templates/vue/server/module-testing.mjs").serveModuleRoutes
          >
        >
      | undefined;

    before(async () => {
      const { serveModuleRoutes } =
        await import("../templates/vue/server/module-testing.mjs");
      served = await serveModuleRoutes(
        [
          {
            id: "relay",
            setup: (server) => {
              server.registerRoute("GET", "/api/_relay/json", (event) =>
                event.backend("/api/maps?status=302"),
              );
              server.registerRoute("GET", "/api/_relay/raw", (event) =>
                fetch(event.backendUrl("/api/internal?status=303"), {
                  redirect: "manual",
                }),
              );
              server.registerRoute("GET", "/api/_relay/unproxied", (event) =>
                fetch(event.backendUrl("/api/unproxied"), {
                  redirect: "manual",
                }),
              );
              server.registerRoute("GET", "/api/_relay/followed", (event) =>
                fetch(event.backendUrl("/api/maps?status=302")),
              );
              server.registerRoute(
                "GET",
                "/api/_relay/own",
                () =>
                  new Response(null, {
                    status: 302,
                    headers: { location: `${state.backendUrl}/api/target` },
                  }),
              );
            },
          },
        ],
        { backendProxies: [{ module: "dms", path: "/api/**" }] },
      );
    });

    after(() => served?.close());

    void it("refuses a redirect to backend(), a JSON call, without following it", async () => {
      const originalError = console.error;
      console.error = () => {};
      try {
        const response = await fetch(`${served?.url}/api/_relay/json`, {
          redirect: "manual",
        });
        assert.equal(response.status, 502);
        assert.deepEqual(await response.json(), {
          message: "error.500.description",
        });
      } finally {
        console.error = originalError;
      }
      assert.equal(state.thirdPartyCalls, 0);
    });

    void it("relays a backend redirect a route returns, on the frontend's origin", async () => {
      const response = await fetch(`${served?.url}/api/_relay/raw`, {
        redirect: "manual",
      });
      assert.equal(response.status, 303);
      assert.equal(
        response.headers.get("location"),
        "/api/target?from=internal#top",
      );
      assert.deepEqual(response.headers.getSetCookie(), [BACKEND_COOKIE]);
    });

    void it("keeps a route's backend redirect to a path the frontend does not proxy on the backend", async () => {
      const response = await fetch(`${served?.url}/api/_relay/unproxied`, {
        redirect: "manual",
      });
      assert.equal(response.status, 302);
      assert.equal(
        response.headers.get("location"),
        `${state.backendUrl}${UNPROXIED_URL}`,
      );
    });

    void it("drops the cookies of another site a route's fetch was redirected to", async () => {
      const response = await fetch(`${served?.url}/api/_relay/followed`, {
        redirect: "manual",
      });
      assert.equal(response.status, 200);
      assert.deepEqual(response.headers.getSetCookie(), []);
    });

    registerModuleRouterVisitTests(state, () => served?.url);

    void it("leaves a Location the route wrote itself as it is", async () => {
      const response = await fetch(`${served?.url}/api/_relay/own`, {
        redirect: "manual",
      });
      assert.equal(
        response.headers.get("location"),
        `${state.backendUrl}/api/target`,
      );
    });
  });
}

void describe("backend redirects", () => {
  const previous = Object.fromEntries(
    ENVIRONMENT.map((name) => [name, process.env[name]]),
  );
  const state: RedirectState = {
    thirdPartyCalls: 0,
    thirdPartyUrl: "",
    backendUrl: "",
    frontendUrl: "",
  };
  const thirdParty = createServer((_request, response) => {
    state.thirdPartyCalls += 1;
    response.writeHead(200, {
      "content-type": "text/html",
      "set-cookie": "NID=tracking; Path=/",
    });
    response.end("<p>third party</p>");
  });
  const backend = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://backend.local");
    const status = Number(url.searchParams.get("status") ?? 302);
    const locations = new Map([
      ["/api/maps", `${state.thirdPartyUrl}/maps/place?q=1`],
      ["/api/public/hook", `${state.thirdPartyUrl}/maps/place?q=1`],
      ["/api/internal", `${state.backendUrl}/api/target?from=internal#top`],
      ["/api/relative", "target?from=relative"],
      ["/api/climbing", `${state.backendUrl}//elsewhere.test/x`],
      ["/api/unproxied", `${state.backendUrl}${UNPROXIED_URL}`],
      ["/api/to-icons", `${state.backendUrl}${url.searchParams.get("to")}`],
    ]);
    const location = locations.get(url.pathname);
    if (location) {
      response.writeHead(status, { location, "set-cookie": BACKEND_COOKIE });
      response.end();
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(`{"reached":"${url.pathname}"}`);
  });
  let frontend: Server | undefined;

  before(async () => {
    state.thirdPartyUrl = await listen(thirdParty);
    state.backendUrl = await listen(backend);
    process.env.DMS_API_BASE_URL = state.backendUrl;
    process.env.DMS_PUBLIC_ENDPOINTS = JSON.stringify([
      { path: "/api/public/hook" },
    ]);
    process.env.DMS_SESSION_SECRET ??=
      "a-test-only-session-secret-of-32-characters";
    const runtime = await import("../templates/vue/server.mjs");
    frontend = createServer(runtime.handleRequestSafely);
    state.frontendUrl = await listen(frontend);
  });

  beforeEach(() => {
    state.thirdPartyCalls = 0;
  });

  after(() => {
    for (const name of ENVIRONMENT)
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    frontend?.closeAllConnections();
    frontend?.close();
    backend.close();
    thirdParty.close();
  });

  function visit(path: string, init: RequestInit = {}) {
    return fetch(`${state.frontendUrl}${path}`, {
      redirect: "manual",
      ...init,
    });
  }

  registerProxiedRedirectTests(state, visit);

  void it("relays a public endpoint's redirect without following it", async () => {
    const response = await visit("/api/public/hook?status=307", {
      method: "POST",
      body: "{}",
    });
    assert.equal(response.status, 307);
    assert.equal(
      response.headers.get("location"),
      `${state.thirdPartyUrl}/maps/place?q=1`,
    );
    assert.equal(state.thirdPartyCalls, 0);
  });

  registerModuleRouteTests(state);
});

void describe("relayedLocation", () => {
  const backend = "http://backend.test";
  const fetched = `${backend}/api/files/1`;
  const proxied = (path: string) => path.startsWith("/api/");

  void it("names a proxied backend path on the frontend", () => {
    assert.equal(
      relayedLocation(`${backend}/api/files/2?v=1#x`, fetched, proxied),
      "/api/files/2?v=1#x",
    );
    assert.equal(
      relayedLocation("../files/3", fetched, proxied),
      "/api/files/3",
    );
  });

  void it("keeps a backend path the frontend does not proxy absolute", () => {
    assert.equal(
      relayedLocation(`${backend}${UNPROXIED_URL}`, fetched, proxied),
      `${backend}${UNPROXIED_URL}`,
    );
    assert.equal(
      relayedLocation(UNPROXIED_URL, fetched, proxied),
      `${backend}${UNPROXIED_URL}`,
    );
  });

  void it("keeps every backend location absolute without a proxied path", () => {
    assert.equal(
      relayedLocation(`${backend}/api/files/2`, fetched),
      `${backend}/api/files/2`,
    );
  });

  void it("keeps a path that starts with // a path", () => {
    assert.equal(
      relayedLocation(`${backend}//elsewhere.test/x`, fetched, () => true),
      "/.//elsewhere.test/x",
    );
  });

  void it("keeps another site's location as it came", () => {
    assert.equal(
      relayedLocation("https://maps.test/place", fetched, () => true),
      "https://maps.test/place",
    );
  });
});

void describe("isOffSite", () => {
  void it("reads a location naming any host, in any scheme, as another site; a check against one fixed origin lets that origin's own name through", () => {
    for (const location of [
      "http://frontend.local/x",
      "http://evil@frontend.local/x",
      "HTTP://FRONTEND.LOCAL:80/x",
      "https://frontend.local/x",
      "http:evil.com",
      "//evil.com/x",
    ])
      assert.equal(isOffSite(location), true, location);
  });

  void it("keeps paths, queries and fragments on this site", () => {
    for (const location of ["/x", "x", "?q=1", "#h", "/%2F%2Fevil", ""])
      assert.equal(isOffSite(location), false, location);
  });
});
