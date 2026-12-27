import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { join, resolve } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { writeSession } from "../templates/vue/server/auth/session.mjs";
import {
  serverReads,
  type ServerReads,
} from "../templates/vue/server/in-place-render.mjs";
import { requestOf, responseOf } from "./helpers/http-doubles";
import { addressOf } from "./helpers/net";
import { templateModule } from "./helpers/template-copy";

const BEARER = "Bearer access-token";
const ENVIRONMENT = ["DMS_API_BASE_URL", "DMS_SESSION_SECRET"] as const;

async function listen(server: Server): Promise<number> {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return addressOf(server).port;
}

/** A server that keeps the headers of each request, and answers JSON or the redirect its path names, but never `/held`. */
function recorder() {
  const received: IncomingHttpHeaders[] = [];
  const server = createServer((request, response) => {
    received.push(request.headers);
    if (request.url === "/held") return;
    const to = new URL(request.url ?? "/", "http://x").searchParams.get("to");
    response.setHeader("content-type", "application/json");
    if (to) response.setHeader("location", to);
    response.statusCode = to ? 302 : 200;
    response.end("{}");
  });
  return { server, received };
}

function registerTimeoutTest(read: () => ServerReads): void {
  void it("end at their own timeout while the client waits", async () => {
    const held = read()("/held", { timeout: 50, retry: 0 });
    const late = new Promise((settle) => setTimeout(settle, 2_000, "late"));
    await assert.rejects(Promise.race([held, late]), /timeout/i);
  });
}

void describe("the reads of a signed-in visitor's server render", () => {
  const previous = ENVIRONMENT.map(
    (name) => [name, process.env[name]] as const,
  );
  const workspace = mkdtempSync(resolve(".server-reads-"));
  const backend = recorder();
  const publicBackend = recorder();
  const other = recorder();
  const ports = { backend: 0, publicBackend: 0, other: 0 };
  let read: ServerReads;

  before(async () => {
    ports.backend = await listen(backend.server);
    ports.publicBackend = await listen(publicBackend.server);
    ports.other = await listen(other.server);
    process.env.DMS_API_BASE_URL = `http://127.0.0.1:${ports.backend}`;
    process.env.DMS_SESSION_SECRET =
      "test-secret-with-at-least-thirty-two-characters";
    cpSync("templates/vue", workspace, { recursive: true });
    writeFileSync(join(workspace, "package.json"), '{"type":"module"}');
    writeFileSync(
      join(workspace, "generated-frontend-modules.json"),
      JSON.stringify({
        modules: [
          { id: "other", options: { homepage: "/" } },
          {
            id: "dms",
            options: {
              dms: { baseURL: `http://127.0.0.1:${ports.publicBackend}/` },
            },
          },
        ],
      }),
    );
    const response = responseOf();
    writeSession(response, { accessToken: "access-token", persistent: false });
    const request = requestOf({
      headers: {
        cookie: String(response.getHeader("set-cookie")).split(";")[0],
        referer: "https://dashboard.example.test/orders",
        "user-agent": "visitor",
        "x-dms-ui-assistant": "1",
      },
      remoteAddress: "203.0.113.7",
    });
    const { serverComponentFetch } = await templateModule(
      workspace,
      "server/backend-request.mjs",
    );
    read = serverComponentFetch(request, new AbortController().signal);
  });

  beforeEach(() => {
    for (const { received } of [backend, publicBackend, other])
      received.length = 0;
  });

  after(() => {
    for (const { server } of [backend, publicBackend, other]) server.close();
    for (const [name, value] of previous)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    rmSync(workspace, { recursive: true, force: true });
  });

  void it("send the session to the backend, by its path and by each full address it has", async () => {
    await read("/api/items");
    await read(`http://127.0.0.1:${ports.backend}/api/items`);
    await read(`http://localhost:${ports.backend}/api/items`);
    await read(`HTTP://127.0.0.1:${ports.backend}/api/items`);
    await read(`http://127.0.0.1:${ports.publicBackend}/api/items`);
    const seen = [...backend.received, ...publicBackend.received];
    assert.equal(seen.length, 5);
    for (const headers of seen) {
      assert.equal(headers.authorization, BEARER);
      assert.equal(headers["x-forwarded-for"], "203.0.113.7");
    }
  });

  void it("send another address the read's own headers alone", async () => {
    await read(`http://127.0.0.1:${ports.other}/rates`, {
      headers: { "x-api-key": "own", "user-agent": "module" },
    });
    await read(`http://127.0.0.1:${ports.other}/rates`, {
      headers: { authorization: "Bearer own" },
    });
    const [plain, authorized] = other.received;
    assert.equal(plain["x-api-key"], "own");
    assert.equal(plain["user-agent"], "module");
    for (const name of [
      "authorization",
      "referer",
      "x-forwarded-for",
      "x-dms-ui-assistant",
    ])
      assert.equal(plain[name], undefined, name);
    assert.equal(authorized.authorization, "Bearer own");
  });

  void it("judge the address a request hook leaves, and the one a redirect names", async () => {
    await read("/api/items", {
      onRequest: (context) => {
        context.request = `http://127.0.0.1:${ports.other}/hooked`;
      },
    });
    const elsewhere = encodeURIComponent(
      `http://127.0.0.1:${ports.other}/redirected`,
    );
    await read(`/api/items?to=${elsewhere}`);
    assert.equal(other.received.length, 2);
    for (const headers of other.received)
      assert.equal(headers.authorization, undefined);
  });

  registerTimeoutTest(() => read);

  void it("take a host that only looks like the backend's for another address", async () => {
    for (const address of [
      `http://127.0.0.1:${ports.backend}@127.0.0.1:${ports.other}/x`,
      `http:\\\\127.0.0.1:${ports.other}\\x`,
    ])
      await read(address).catch(() => {});
    for (const headers of other.received)
      assert.equal(headers.authorization, undefined);
    assert.equal(backend.received.length, 0);
  });
});

void describe("the reads a second render in place reuses", () => {
  void it("keep a read with its own parser apart from the same read without one", async (t) => {
    const { server, received } = recorder();
    t.after(() => server.close());
    const address = `http://127.0.0.1:${await listen(server)}/items`;
    const read = serverReads(() => ({}));
    const parseResponse = (body: string) => `parsed ${body}`;
    await read(address);
    read.reuseCompletedReads();
    assert.equal(await read(address, { parseResponse }), "parsed {}");
    assert.deepEqual(await read(address), {});
    assert.equal(received.length, 2);
  });
});
