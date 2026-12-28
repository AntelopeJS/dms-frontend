import assert from "node:assert/strict";
import { once } from "node:events";
import { Agent, request as httpRequest } from "node:http";
import { connect } from "node:net";
import { after, before, describe, it, type TestContext } from "node:test";
import { serveModuleRoutes } from "../templates/vue/server/module-testing.mjs";

const ANSWER_TIMEOUT_MS = 3_000;
const LIMIT = 64 * 1024;
const PIECE = "a".repeat(10_000);
const LARGE_BODY = Array.from({ length: 40 }, () => PIECE);

type Outcome = { status: number | undefined; body: string } | "no answer";

let origin = "";
let close: () => Promise<void>;
let background: Promise<string>;

before(async () => {
  const app = await serveModuleRoutes([
    {
      id: "m",
      setup: (server) => {
        const open = { sameOrigin: false, bodyLimit: LIMIT };
        server.registerRoute("GET", "/api/_m/ping", () => ({ ok: true }));
        server.registerRoute("POST", "/api/_m/ignore", () => ({}), open);
        server.registerRoute(
          "POST",
          "/api/_m/first",
          async ({ request }) => {
            const read = await request.body?.getReader().read();
            return { read: read?.done === false };
          },
          { sameOrigin: false, bodyLimit: 10 * LIMIT },
        );
        server.registerRoute(
          "POST",
          "/api/_m/read",
          (event) => event.readJson(),
          open,
        );
        server.registerRoute(
          "POST",
          "/api/_m/echo",
          ({ request }) => new Response(request.body),
          { sameOrigin: false, bodyLimit: 10 * LIMIT },
        );
        server.registerRoute(
          "POST",
          "/api/_m/background",
          ({ request }) => {
            background = request.text();
            return {};
          },
          { sameOrigin: false, bodyLimit: 10 * LIMIT },
        );
        server.registerRoute(
          "POST",
          "/api/_m/later",
          ({ request }) => {
            background = new Promise((settle) => setTimeout(settle, 200)).then(
              () => request.text(),
            );
            return {};
          },
          { sameOrigin: false, bodyLimit: 10 * LIMIT },
        );
        server.registerRoute(
          "POST",
          "/api/_m/form",
          async ({ request }) => {
            const form = await request.formData();
            return { name: form.get("name") };
          },
          open,
        );
      },
    },
  ]);
  origin = app.url;
  close = app.close;
});

after(() => close());

/** A client that sends every request over one kept-alive connection. */
function oneConnection(t: TestContext) {
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  return (path: string, chunks?: string[]) =>
    new Promise<Outcome>((settle) => {
      const request = httpRequest(
        `${origin}${path}`,
        { method: chunks ? "POST" : "GET", agent },
        (response) => {
          let body = "";
          response.on("data", (chunk: Buffer) => (body += chunk));
          response.on("end", () => {
            clearTimeout(timer);
            settle({ status: response.statusCode, body });
          });
        },
      );
      const timer = setTimeout(() => {
        settle("no answer");
        request.destroy();
      }, ANSWER_TIMEOUT_MS);
      request.on("error", () => settle("no answer"));
      for (const chunk of chunks ?? []) request.write(chunk);
      request.end();
    });
}

/** The status line answered to a client that goes quiet after `chunks`. */
function quietClient(t: TestContext, path: string, chunks: string[]) {
  const { hostname, port } = new URL(origin);
  return new Promise<string>((settle) => {
    const socket = connect(Number(port), hostname, () => {
      socket.write(
        `POST ${path} HTTP/1.1\r\nHost: a\r\nTransfer-Encoding: chunked\r\n\r\n`,
      );
      for (const chunk of chunks)
        socket.write(`${chunk.length.toString(16)}\r\n${chunk}\r\n`);
    });
    const timer = setTimeout(() => settle("no answer"), ANSWER_TIMEOUT_MS);
    t.after(() => {
      clearTimeout(timer);
      socket.destroy();
    });
    socket.on("error", () => settle("no answer"));
    socket.once("data", (data) => settle(String(data).split("\r\n")[0]));
  });
}

void describe("The request body of a module route", () => {
  for (const [name, path, status] of [
    ["leaves unread", "/api/_m/ignore", 200],
    ["reads in part", "/api/_m/first", 200],
    ["refuses past its limit", "/api/_m/read", 413],
  ] as const) {
    void it(`that the route ${name} leaves the connection to its next request`, async (t) => {
      const send = oneConnection(t);
      const answer = await send(path, LARGE_BODY);
      assert.equal(answer === "no answer" ? answer : answer.status, status);
      assert.deepEqual(await send("/api/_m/ping"), {
        status: 200,
        body: '{"ok":true}',
      });
    });

    void it(`that the route ${name} does not hold back the answer to a client gone quiet`, async (t) => {
      const line = await quietClient(t, path, LARGE_BODY);
      assert.match(line, new RegExp(`^HTTP/1\\.1 ${status} `));
    });
  }

  void it(
    "that ends after the answer leaves the connection open past the drop delay",
    { timeout: ANSWER_TIMEOUT_MS },
    async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const { hostname, port } = new URL(origin);
      const socket = connect(Number(port), hostname);
      t.after(() => socket.destroy());
      const statusLine = async () => {
        const received: unknown[] = await once(socket, "data");
        return String(received[0]).split("\r\n")[0];
      };
      const ping = "GET /api/_m/ping HTTP/1.1\r\nHost: a\r\n\r\n";
      const frame = `${PIECE.length.toString(16)}\r\n${PIECE}\r\n`;
      socket.write(
        `POST /api/_m/ignore HTTP/1.1\r\nHost: a\r\nTransfer-Encoding: chunked\r\n\r\n${frame.repeat(20)}`,
      );
      assert.equal(await statusLine(), "HTTP/1.1 200 OK");
      await new Promise((settle) => setImmediate(settle));
      socket.write(`0\r\n\r\n${ping}`);
      assert.equal(await statusLine(), "HTTP/1.1 200 OK");
      t.mock.timers.tick(60_000);
      socket.write(ping);
      assert.equal(await statusLine(), "HTTP/1.1 200 OK");
    },
  );

  void it("reaches whole a route that still reads it after it answered", async (t) => {
    const send = oneConnection(t);
    for (const chunks of [["{}"], LARGE_BODY]) {
      await send("/api/_m/background", chunks);
      assert.equal(await background, chunks.join(""));
    }
  });

  void it("fails a route that starts to read it after it answered, rather than cut it short", async (t) => {
    await oneConnection(t)("/api/_m/later", LARGE_BODY);
    await assert.rejects(background, /The request body was dropped/);
  });

  void it("reaches a route that reads it whole", async (t) => {
    const send = oneConnection(t);
    assert.deepEqual(await send("/api/_m/read", ['{"a"', ":1}"]), {
      status: 200,
      body: '{"a":1}',
    });
    assert.deepEqual(await send("/api/_m/echo", LARGE_BODY), {
      status: 200,
      body: LARGE_BODY.join(""),
    });
    const form = new FormData();
    form.set("name", "ada");
    const response = await fetch(`${origin}/api/_m/form`, {
      method: "POST",
      body: form,
    });
    assert.deepEqual(await response.json(), { name: "ada" });
  });
});
