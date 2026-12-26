import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { after, before, beforeEach, describe, it } from "node:test";
import "./fixtures/dms-backend-proxies.mts";
import { requestOf, responseOf } from "./helpers/http-doubles";
import { addressOf } from "./helpers/net";

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = addressOf(server);
  return address.port;
}

async function sessionCookie(
  session: Parameters<
    typeof import("../templates/vue/server/auth/session.mjs").writeSession
  >[1],
): Promise<string> {
  const { writeSession } =
    await import("../templates/vue/server/auth/session.mjs");
  const response = responseOf();
  writeSession(response, session);
  return [response.getHeaders()["set-cookie"] ?? []]
    .flat()
    .map((value) => value.split(";")[0])
    .join("; ");
}

/**
 * The backend checks where a beacon comes from and limits each client: the
 * proxy tells it the Origin, the Referer and the client's address, which no
 * caller can make up unless a trusted reverse proxy stands in front.
 */
function registerClientTests(
  frontendUrl: () => string,
  received: () => IncomingHttpHeaders,
): void {
  void it("relays the realtime session and connection by name, and no other custom header", async () => {
    const response = await fetch(`${frontendUrl()}/api/items`, {
      headers: {
        "x-realtime-session": "session-1",
        "x-realtime-connection": "connection-7",
        "x-realtime-other": "not relayed",
        "x-time-zone": "Europe/Brussels",
        "x-custom": "dropped",
      },
    });
    assert.equal(response.status, 200);
    await response.arrayBuffer();
    assert.equal(received()["x-realtime-session"], "session-1");
    assert.equal(received()["x-realtime-connection"], "connection-7");
    assert.equal(received()["x-realtime-other"], undefined);
    assert.equal(received()["x-time-zone"], undefined);
    assert.equal(received()["x-custom"], undefined);
  });

  void it("sets the client alone on a request no proxy forwarded", async () => {
    const response = await fetch(`${frontendUrl()}/api/items`);
    assert.equal(response.status, 200);
    await response.arrayBuffer();
    assert.equal(received()["x-forwarded-for"], "127.0.0.1");
    assert.equal(received().origin, undefined);
    assert.equal(received().referer, undefined);
  });

  void it("sends the client the platform header names, with the platform's scheme and host", async () => {
    process.env.DMS_CLIENT_IP_HEADER = "X-Client-IP";
    const response = await fetch(`${frontendUrl()}/api/items`, {
      headers: {
        "x-client-ip": "203.0.113.7",
        "x-forwarded-for": "198.51.100.66, 10.0.0.1",
        "x-forwarded-proto": "https",
        "x-forwarded-host": "app.example.test",
      },
    });
    assert.equal(response.status, 200);
    await response.arrayBuffer();
    assert.equal(received()["x-forwarded-for"], "203.0.113.7");
    assert.equal(received()["x-client-ip"], "203.0.113.7");
    assert.equal(received()["x-forwarded-proto"], "https");
    assert.equal(received()["x-forwarded-host"], "app.example.test");
  });

  void it("falls back to the socket when the platform header is absent", async () => {
    process.env.DMS_CLIENT_IP_HEADER = "X-Client-IP";
    const response = await fetch(`${frontendUrl()}/api/items`, {
      headers: {
        "x-forwarded-for": "198.51.100.66",
        "x-forwarded-proto": "https",
        "x-forwarded-host": "spoofed.example.test",
      },
    });
    assert.equal(response.status, 200);
    await response.arrayBuffer();
    assert.equal(received()["x-forwarded-for"], "127.0.0.1");
    assert.equal(received()["x-client-ip"], "127.0.0.1");
    assert.equal(received()["x-forwarded-proto"], "http");
    assert.equal(received()["x-forwarded-host"], new URL(frontendUrl()).host);
  });

  void it("sends the client a trusted reverse proxy saw, the same as a module route sends", async () => {
    process.env.DMS_TRUSTED_PROXY_HOPS = "1";
    const response = await fetch(`${frontendUrl()}/api/items`, {
      headers: {
        "x-forwarded-for": "203.0.113.66, 198.51.100.7",
        "x-forwarded-proto": "https",
        "x-forwarded-host": "app.example.test",
      },
    });
    assert.equal(response.status, 200);
    await response.arrayBuffer();
    assert.equal(received()["x-forwarded-for"], "198.51.100.7");
    assert.equal(received()["x-forwarded-proto"], "https");
    assert.equal(received()["x-forwarded-host"], "app.example.test");

    const { backend: moduleRouteCall } =
      await import("../templates/vue/server/auth/backend.mjs");
    await moduleRouteCall(
      "/api/items",
      requestOf({
        headers: { "x-forwarded-for": "203.0.113.66, 198.51.100.7" },
        remoteAddress: "127.0.0.1",
      }),
    );
    assert.equal(received()["x-forwarded-for"], "198.51.100.7");
  });

  void it("ignores a client IP header no platform is configured to write", async () => {
    const response = await fetch(`${frontendUrl()}/api/items`, {
      headers: {
        "x-client-ip": "203.0.113.7",
        "x-forwarded-proto": "https",
        "x-forwarded-host": "spoofed.example.test",
      },
    });
    assert.equal(response.status, 200);
    await response.arrayBuffer();
    assert.equal(received()["x-forwarded-for"], "127.0.0.1");
    assert.equal(received()["x-client-ip"], undefined);
    assert.equal(received()["x-forwarded-proto"], "http");
    assert.equal(received()["x-forwarded-host"], new URL(frontendUrl()).host);
  });
}

void describe("the proxy forwards who is asking", () => {
  const previous = {
    backend: process.env.DMS_API_BASE_URL,
    clientIpHeader: process.env.DMS_CLIENT_IP_HEADER,
    endpoints: process.env.DMS_PUBLIC_ENDPOINTS,
    hops: process.env.DMS_TRUSTED_PROXY_HOPS,
    secret: process.env.DMS_SESSION_SECRET,
  };
  let received: IncomingHttpHeaders = {};
  const backend = createServer((request, response) => {
    received = request.headers;
    request.resume();
    request.on("end", () => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end("{}");
    });
  });
  let frontendUrl = "";
  let frontend: Server | undefined;

  before(async () => {
    process.env.DMS_API_BASE_URL = `http://127.0.0.1:${await listen(backend)}`;
    process.env.DMS_PUBLIC_ENDPOINTS = JSON.stringify([
      { path: "/api/tracker/beacon", headers: ["x-tracker-site"] },
    ]);
    process.env.DMS_SESSION_SECRET =
      "test-secret-with-at-least-thirty-two-characters";
    const runtime = await import("../templates/vue/server.mjs");
    frontend = createServer(runtime.handleRequestSafely);
    frontendUrl = `http://127.0.0.1:${await listen(frontend)}`;
  });

  beforeEach(() => {
    received = {};
    delete process.env.DMS_TRUSTED_PROXY_HOPS;
    delete process.env.DMS_CLIENT_IP_HEADER;
  });

  after(() => {
    for (const [name, value] of Object.entries({
      DMS_API_BASE_URL: previous.backend,
      DMS_CLIENT_IP_HEADER: previous.clientIpHeader,
      DMS_PUBLIC_ENDPOINTS: previous.endpoints,
      DMS_TRUSTED_PROXY_HOPS: previous.hops,
      DMS_SESSION_SECRET: previous.secret,
    })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    frontend?.close();
    backend.close();
  });

  void it("sends a public endpoint the Origin, the Referer and the client, never the session", async () => {
    const cookie = await sessionCookie({
      accessToken: "access",
      accountId: "account-a",
      persistent: false,
      user: { id: "account-a" },
    });
    const response = await fetch(`${frontendUrl}/api/tracker/beacon`, {
      method: "POST",
      headers: {
        cookie,
        origin: "https://shop.example.test",
        referer: "https://shop.example.test/cart?step=2",
        "x-tracker-site": "shop",
        "x-forwarded-for": "203.0.113.9",
        "x-forwarded-proto": "https",
        "x-forwarded-host": "spoofed.example.test",
        "content-type": "application/json",
      },
      body: "{}",
    });
    assert.equal(response.status, 200);
    await response.arrayBuffer();
    assert.equal(received.origin, "https://shop.example.test");
    assert.equal(received.referer, "https://shop.example.test/cart?step=2");
    assert.equal(received["x-tracker-site"], "shop");
    assert.equal(received["x-forwarded-for"], "127.0.0.1");
    assert.equal(received["x-forwarded-proto"], "http");
    assert.equal(received["x-forwarded-host"], new URL(frontendUrl).host);
    assert.equal(received.authorization, undefined);
    assert.equal(received.cookie, undefined);
  });

  void it("relays the Content-Length of a POST, so the backend sees the declared size", async () => {
    const body = JSON.stringify({ text: "hello" });
    const response = await fetch(`${frontendUrl}/api/tracker/beacon`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    assert.equal(response.status, 200);
    await response.arrayBuffer();
    assert.equal(received["content-length"], String(Buffer.byteLength(body)));
    assert.equal(received["transfer-encoding"], undefined);
  });

  registerClientTests(
    () => frontendUrl,
    () => received,
  );
});
