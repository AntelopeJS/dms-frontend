import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { after, before, describe, it } from "node:test";
import { serveModuleRoutes } from "../templates/vue/server/module-testing.mjs";
import { addressOf } from "./helpers/net";

const INLINE = 'inline; filename="upload"';

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${addressOf(server).port}`;
}

void describe("files a module route relays", () => {
  let answer: Record<string, string> = {};
  let origin = "";
  const closing: (() => void)[] = [];
  const previousBackend = process.env.DMS_API_BASE_URL;

  before(async () => {
    const storage = createServer((_request, response) => {
      response.writeHead(200, answer);
      response.end("body");
    });
    const storageUrl = await listen(storage);
    const backend = createServer((request, response) => {
      if (request.url === "/api/link")
        response.writeHead(302, { location: `${storageUrl}/signed` }).end();
      else response.writeHead(200, answer).end("body");
    });
    process.env.DMS_API_BASE_URL = await listen(backend);
    const app = await serveModuleRoutes([
      {
        id: "files",
        setup: (server) => {
          server.registerRoute("GET", "/files/direct", (event) =>
            fetch(event.backendUrl("/api/file")),
          );
          server.registerRoute("GET", "/files/redirected", (event) =>
            fetch(event.backendUrl("/api/link")),
          );
          server.registerRoute(
            "GET",
            "/files/own",
            () => new Response("body", { headers: answer }),
          );
        },
      },
    ]);
    origin = app.url;
    closing.push(
      () => storage.close(),
      () => backend.close(),
      () => void app.close(),
    );
  });

  after(() => {
    for (const close of closing) close();
    if (previousBackend === undefined) delete process.env.DMS_API_BASE_URL;
    else process.env.DMS_API_BASE_URL = previousBackend;
  });

  async function isolation(path: string, headers: Record<string, string>) {
    answer = headers;
    const response = await fetch(`${origin}${path}`);
    assert.equal(await response.text(), "body");
    return [
      response.headers.get("content-security-policy"),
      response.headers.get("x-content-type-options"),
    ];
  }

  for (const path of ["/files/direct", "/files/redirected"])
    void it(`are kept apart from the dashboard, as the proxy keeps them: ${path}`, async () => {
      for (const type of ["text/html", "image/svg+xml"])
        assert.deepEqual(
          await isolation(path, {
            "content-type": type,
            "content-disposition": INLINE,
          }),
          ["sandbox", "nosniff"],
          type,
        );
      assert.deepEqual(
        await isolation(path, {
          "content-type": "application/pdf",
          "content-disposition": INLINE,
        }),
        [null, "nosniff"],
      );
    });

  void it("keep the policy the backend states itself", async () => {
    const headers = {
      "content-type": "text/html",
      "content-disposition": INLINE,
      "content-security-policy": "default-src 'none'",
    };
    assert.deepEqual(await isolation("/files/direct", headers), [
      "default-src 'none'",
      "nosniff",
    ]);
  });

  void it("leave an answer the route makes itself as it is", async () => {
    const headers = {
      "content-type": "text/html",
      "content-disposition": INLINE,
    };
    assert.deepEqual(await isolation("/files/own", headers), [null, null]);
  });
});
