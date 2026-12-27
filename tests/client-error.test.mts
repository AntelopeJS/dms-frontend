import * as assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { handleClientError } from "../templates/vue/server/client-error.mjs";
import { SERVER_OPTIONS } from "../templates/vue/server/proxy-transfers.mjs";
import { createServer } from "node:http";
import { connect } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, type TestContext } from "node:test";
import { addressOf } from "./helpers/net";

const SERVER = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../templates/vue/server.mjs",
);
const READY = /✓ Server ready on http:\/\/127\.0\.0\.1:(\d+)/;
const HINT = /headers exceed the \d+-byte limit[^]*clear this site's cookies/;
/** Cookies a browser piled up on localhost, past what Node parses. */
const OVERSIZED_REQUEST = cookieRequest(SERVER_OPTIONS.maxHeaderSize);

function cookieRequest(cookieBytes: number) {
  return (
    "GET /healthz-not-a-route HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n" +
    `Cookie: stale=${"x".repeat(cookieBytes)}\r\n\r\n`
  );
}

async function startServer(context: TestContext) {
  const server = spawn(process.execPath, [SERVER], {
    env: { ...process.env, PORT: "0", HOST: "127.0.0.1", DMS_DEV: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  context.after(() => server.kill());
  const output = { stdout: "", stderr: "" };
  server.stderr.on("data", (chunk: Buffer) => (output.stderr += chunk));
  const port = await new Promise<number>((settle, fail) => {
    server.stdout.on("data", (chunk: Buffer) => {
      output.stdout += chunk;
      const match = output.stdout.match(READY);
      if (match) settle(Number(match[1]));
    });
    server.on("exit", (code) =>
      fail(new Error(`server exited (${code}) before ready: ${output.stderr}`)),
    );
  });
  return { port, output };
}

/** Send `request` raw, and resolve with everything the server answers. */
function exchange(port: number, request: string): Promise<string> {
  return new Promise((settle, fail) => {
    let answer = "";
    const socket = connect(port, "127.0.0.1", () => socket.write(request));
    socket.on("data", (chunk) => (answer += chunk));
    socket.on("close", () => settle(answer));
    socket.on("error", (error: NodeJS.ErrnoException) =>
      error.code === "ECONNRESET" ? settle(answer) : fail(error),
    );
  });
}

void describe("requests Node rejects before the frontend handler", () => {
  void it(
    "answers oversized headers with 431 and explains it once",
    { timeout: 15_000 },
    async (context) => {
      const { port, output } = await startServer(context);
      for (let attempt = 0; attempt < 2; attempt++) {
        const answer = await exchange(port, OVERSIZED_REQUEST);
        assert.match(
          answer,
          /^HTTP\/1\.1 431 Request Header Fields Too Large\r\n/,
        );
        assert.match(answer, /Content-Type: text\/html/);
        assert.match(
          answer,
          /clear the cookies for localhost \(or this host\)/,
        );
      }
      assert.match(output.stderr, HINT);
      assert.equal(
        output.stderr.match(new RegExp(HINT, "g"))?.length,
        1,
        "a retried page logs the hint once",
      );
    },
  );

  void it(
    "serves a request carrying 60 KiB of cookies",
    { timeout: 15_000 },
    async (context) => {
      const { port } = await startServer(context);
      const answer = await exchange(port, cookieRequest(60 * 1024));
      assert.match(answer, /^HTTP\/1\.1 \d{3} /);
      assert.doesNotMatch(answer, /^HTTP\/1\.1 (431|400) /);
    },
  );

  void it(
    "answers any other malformed request with 400",
    { timeout: 15_000 },
    async (context) => {
      const { port, output } = await startServer(context);
      const answer = await exchange(port, "NOT A REQUEST\r\n\r\n");
      assert.match(answer, /^HTTP\/1\.1 400 Bad Request\r\n/);
      assert.doesNotMatch(output.stderr, HINT);
    },
  );

  void it(
    "answers a request that never ends as Node does without a listener",
    { timeout: 15_000 },
    async (context) => {
      const answerOf = async (explained: boolean) => {
        const server = createServer({
          headersTimeout: 100,
          requestTimeout: 200,
          connectionsCheckingInterval: 25,
        });
        if (explained)
          server.on("clientError", (error, socket) =>
            handleClientError(error, socket, SERVER_OPTIONS.maxHeaderSize),
          );
        context.after(() => server.close());
        await new Promise<void>((listening) =>
          server.listen(0, "127.0.0.1", listening),
        );
        return exchange(
          addressOf(server).port,
          "GET / HTTP/1.1\r\nHost: a\r\n",
        );
      };
      const expected = await answerOf(false);
      assert.match(expected, /^HTTP\/1\.1 408 /);
      assert.equal(await answerOf(true), expected);
    },
  );
});
