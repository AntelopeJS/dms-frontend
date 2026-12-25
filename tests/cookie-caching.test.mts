import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { writeSession } from "../templates/vue/server/auth/session.mjs";
import { serveModuleRoutes } from "../templates/vue/server/module-testing.mjs";
import { writeProxyHeaders } from "../templates/vue/server/proxy-headers.mjs";
import { defineDmsServer } from "../templates/vue/server-module";
import { responseOf } from "./helpers/http-doubles";

const PUBLIC = "public, max-age=31536000";

process.env.DMS_SESSION_SECRET ??=
  "a-test-only-session-secret-of-32-characters";

/** The cache headers a proxied file goes out with, its request's session renewed or not. */
function relayed(isRenewed: boolean, headers: Record<string, string>) {
  const response = responseOf();
  if (isRenewed)
    writeSession(response, { accessToken: "renewed", persistent: true });
  writeProxyHeaders(
    response,
    {
      status: 200,
      headers: new Headers(headers),
      url: "http://backend.test/api/files/1",
    },
    undefined,
  );
  return ["cache-control", "cdn-cache-control"].map((name) =>
    response.getHeader(name),
  );
}

void describe("an answer that writes the session cookie", () => {
  void it("reaches no shared cache when the proxy relays a public file", () => {
    for (const stated of [PUBLIC, "max-age=60", "s-maxage=60"])
      assert.deepEqual(
        relayed(true, {
          "cache-control": stated,
          "cdn-cache-control": "max-age=60",
        }),
        ["private, no-cache", undefined],
      );
    assert.deepEqual(relayed(true, {}), ["private, no-cache", undefined]);
  });

  void it("keeps the backend's own rule when it already bars shared caches", () => {
    for (const stated of ["no-store", "private, max-age=60"])
      assert.deepEqual(relayed(true, { "cache-control": stated }), [
        stated,
        undefined,
      ]);
  });

  void it("leaves a public file without such a cookie public", () => {
    const headers = {
      "cache-control": PUBLIC,
      "cdn-cache-control": "max-age=60",
    };
    assert.deepEqual(relayed(false, headers), [PUBLIC, "max-age=60"]);
    assert.deepEqual(
      relayed(false, { ...headers, "set-cookie": "backend=1" }),
      [PUBLIC, "max-age=60"],
    );
  });

  void it("reaches no shared cache when a module route answers it", async () => {
    const served = await serveModuleRoutes([
      {
        id: "shop",
        setup: defineDmsServer((server) => {
          server.registerRoute("GET", "/api/_shop/:kind", (event) => {
            if (event.params.kind === "session")
              event.session.write({ accessToken: "new", persistent: true });
            if (event.params.kind === "own")
              event.cookies.writeSealed("flow", { step: 1 });
            return new Response("file", {
              headers: { "cache-control": PUBLIC },
            });
          });
        }),
      },
    ]);
    try {
      const rules = [];
      for (const kind of ["session", "own"]) {
        const response = await fetch(`${served.url}/api/_shop/${kind}`);
        await response.text();
        rules.push(response.headers.get("cache-control"));
      }
      assert.deepEqual(rules, ["private, no-cache", PUBLIC]);
    } finally {
      await served.close();
    }
  });
});
