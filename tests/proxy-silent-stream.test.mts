import assert from "node:assert/strict";
import { createServer, get } from "node:http";
import { after, before, describe, it, mock } from "node:test";
import { inspect } from "node:util";
import type { Dispatcher } from "undici";
import "./fixtures/dms-backend-proxies.mts";
import { addressOf } from "./helpers/net";

type Handle = typeof import("../templates/vue/server.mjs").handleRequestSafely;

type ProxiedInit = RequestInit & { dispatcher?: Dispatcher };

/** The options undici keeps on a dispatcher are hidden: only its inspection shows them. */
function describeDispatcher(dispatcher: Dispatcher): string {
  return inspect(dispatcher, { showHidden: true, depth: 4 });
}

void describe("a proxied event stream that stays silent", () => {
  const previousBackend = process.env.DMS_API_BASE_URL;
  const backend = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(": connected\n\n");
  });
  const frontend = createServer();

  before(async () => {
    await new Promise<void>((resolve) =>
      backend.listen(0, "127.0.0.1", resolve),
    );
    process.env.DMS_API_BASE_URL = `http://127.0.0.1:${addressOf(backend).port}`;
    const { handleRequestSafely }: { handleRequestSafely: Handle } =
      await import("../templates/vue/server.mjs");
    frontend.on(
      "request",
      (request, response) => void handleRequestSafely(request, response),
    );
    await new Promise<void>((resolve) =>
      frontend.listen(0, "127.0.0.1", resolve),
    );
  });

  after(() => {
    mock.restoreAll();
    process.env.DMS_API_BASE_URL = previousBackend;
    frontend.close();
    frontend.closeAllConnections();
    backend.close();
    backend.closeAllConnections();
  });

  void it("is fetched without the 300 s header and body timeouts", async () => {
    const realFetch = globalThis.fetch;
    const dispatchers: Dispatcher[] = [];
    mock.method(
      globalThis,
      "fetch",
      (input: Parameters<typeof fetch>[0], init?: ProxiedInit) => {
        if (init?.dispatcher) dispatchers.push(init.dispatcher);
        return realFetch(input, init);
      },
    );
    await new Promise<void>((resolve) => {
      const outgoing = get(
        {
          host: "127.0.0.1",
          port: addressOf(frontend).port,
          path: "/dms/dev",
          agent: false,
        },
        (incoming) => {
          incoming.once("data", () => {
            outgoing.destroy();
            resolve();
          });
          incoming.on("error", () => {});
        },
      );
      outgoing.on("error", () => {});
    });

    assert.equal(dispatchers.length, 1);
    const description = describeDispatcher(dispatchers[0]);
    assert.match(description, /headersTimeout: 0/);
    assert.match(description, /bodyTimeout: 0/);
  });
});
