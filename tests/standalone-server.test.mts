import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { SERVER_OPTIONS } from "../templates/vue/server/proxy-transfers.mjs";
import { backendUrlOf, startServer } from "./helpers/standalone-server";

const REQUEST_TIMEOUT = /requestTimeout=(\d+)/;
/** Prints the request timeout each HTTP server listens with. */
const REPORT_REQUEST_TIMEOUT = `data:text/javascript,${encodeURIComponent(`
import { Server } from "node:http";
const listen = Server.prototype.listen;
Server.prototype.listen = function (...args) {
  process.stderr.write("requestTimeout=" + this.requestTimeout + "\\n");
  return listen.apply(this, args);
};
`)}`;

function failingBackend(context: TestContext): Promise<string> {
  return backendUrlOf(context, (_request, response) => {
    response.writeHead(503, { "content-type": "application/json" });
    response.end("{}");
  });
}

void describe("the standalone frontend server", () => {
  void it(
    "keeps serving after a backend failure",
    { timeout: 15_000 },
    async (context) => {
      const { port, exited } = await startServer(
        context,
        await failingBackend(context),
      );
      let running = true;
      void exited.then(() => (running = false));
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await fetch(`http://127.0.0.1:${port}/broken`, {
          headers: { "x-inertia": "true" },
        });
        await response.body?.cancel();
        assert.equal(response.status, 503);
      }
      assert.equal(running, true);
    },
  );

  void it(
    "gives a slow upload the server's own request timeout, not Node's",
    { timeout: 15_000 },
    async (context) => {
      const { output } = await startServer(
        context,
        await failingBackend(context),
        { preload: REPORT_REQUEST_TIMEOUT },
      );
      assert.equal(
        Number(output.stderr.match(REQUEST_TIMEOUT)?.[1]),
        SERVER_OPTIONS.requestTimeout,
      );
    },
  );
});
