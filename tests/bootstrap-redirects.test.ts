import * as assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { after, before, describe, it } from "node:test";
import { fetchManifest } from "../src/manifest";
import { reportFrontendReady } from "../src/module-set";
import { closeServer, frontendManifest } from "./helpers/manifest-backend";
import { addressOf } from "./helpers/net";

const SECRET = "the-secret";

interface Received {
  method: string | undefined;
  url: string;
  credential: string | string[] | undefined;
  body: string;
}

/**
 * A server that answers `/moved` paths itself, and redirects any other one to
 * the same path under `target()`.
 */
async function startServer(
  received: Received[],
  target: () => string,
): Promise<{ server: Server; baseUrl: string }> {
  const server = createServer((request, response) => {
    const url = request.url ?? "/";
    let body = "";
    request.on("data", (chunk) => (body += String(chunk)));
    request.on("end", () => {
      received.push({
        method: request.method,
        url,
        credential: request.headers["x-dms-bootstrap"],
        body,
      });
      if (url.startsWith("/moved")) {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify(frontendManifest));
        return;
      }
      response.writeHead(307, { location: `${target()}/moved${url}` }).end();
    });
  });
  await new Promise<void>((settle) => server.listen(0, "127.0.0.1", settle));
  return { server, baseUrl: `http://127.0.0.1:${addressOf(server).port}` };
}

void describe("the bootstrap credential on a redirected request", () => {
  const atBackend: Received[] = [];
  const elsewhere: Received[] = [];
  const servers: Server[] = [];
  let backendUrl = "";
  let otherUrl = "";
  let target = "";

  before(async () => {
    const backend = await startServer(atBackend, () => target);
    const other = await startServer(elsewhere, () => target);
    servers.push(backend.server, other.server);
    backendUrl = backend.baseUrl;
    otherUrl = other.baseUrl;
  });

  after(async () => {
    await Promise.all(servers.map(closeServer));
  });

  const requests = {
    "a manifest request": () => fetchManifest(backendUrl, undefined, SECRET),
    "a ready report": () =>
      reportFrontendReady(backendUrl, [{ name: "shop" }], SECRET),
  };

  for (const [name, send] of Object.entries(requests)) {
    void it(`follows ${name} to another origin without it`, async () => {
      target = otherUrl;
      elsewhere.length = 0;
      assert.ok(await send());
      assert.equal(elsewhere.length, 1);
      assert.equal(elsewhere[0].credential, undefined);
    });

    void it(`stays with ${name} the backend redirects to itself`, async () => {
      target = "";
      atBackend.length = 0;
      assert.ok(await send());
      const [first, second] = atBackend;
      assert.equal(second.url, `/moved${first.url}`);
      assert.deepEqual({ ...second, url: first.url }, first);
      assert.equal(second.credential, SECRET);
    });
  }

  void it("stays with a request the backend moves to HTTPS", async (context) => {
    const sent: [string, boolean][] = [];
    context.mock.method(
      globalThis,
      "fetch",
      (url: URL, init: { headers: Record<string, string> }) => {
        sent.push([url.origin, init.headers["x-dms-bootstrap"] === SECRET]);
        return Promise.resolve(
          url.protocol === "https:"
            ? Response.json(frontendManifest)
            : new Response(null, {
                status: 301,
                headers: { location: `https://${url.host}${url.pathname}` },
              }),
        );
      },
    );
    await fetchManifest("http://backend.test", undefined, SECRET);
    assert.deepEqual(sent, [
      ["http://backend.test", true],
      ["https://backend.test", true],
    ]);
  });
});
