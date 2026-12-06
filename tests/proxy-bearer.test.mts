import assert from "node:assert/strict";
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { after, before, beforeEach, describe, it } from "node:test";
import { responseOf } from "./helpers/http-doubles";
import { addressOf } from "./helpers/net";

/**
 * The DMS's own prefixes, and the paths of its MCP server and OAuth flow
 * declared with `auth: "bearer"`, as the routing docs tell an operator whose
 * agents reach only the dashboard's address.
 */
const PROXIES = [
  { path: "/api/**" },
  { path: "/dms/**" },
  { path: "/dms/mcp", auth: "bearer" },
  { path: "/dms/oauth/**", auth: "bearer" },
  { path: "/.well-known/oauth-protected-resource/**", auth: "bearer" },
  { path: "/.well-known/oauth-authorization-server/**", auth: "bearer" },
];

const AGENT_TOKEN = "Bearer dmsm_agent-token";
const SESSION_TOKEN = "Bearer session-access";
const METADATA_PATHS = [
  "/.well-known/oauth-protected-resource/dms/mcp",
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-authorization-server",
];

type Received = { method: string; url: string; headers: IncomingHttpHeaders };

/** What the backend double saw, and the event streams it holds open. */
type BackendState = { received: Received[]; openStreams: ServerResponse[] };

const backendState: BackendState = { received: [], openStreams: [] };

/** Where the frontend listens, and a signed-in visitor's session cookie. */
type Frontend = { url: () => string; cookie: () => string };

async function sessionCookie(): Promise<string> {
  const { writeSession } =
    await import("../templates/vue/server/auth/session.mjs");
  const response = responseOf();
  writeSession(response, {
    accessToken: "session-access",
    accountId: "account-a",
    persistent: false,
    user: { id: "account-a" },
  });
  return [response.getHeaders()["set-cookie"] ?? []]
    .flat()
    .map((value) => value.split(";")[0])
    .join("; ");
}

function answerJson(
  response: ServerResponse,
  status: number,
  body: Readonly<Record<string, string>>,
  headers: Record<string, string> = {},
): void {
  response.writeHead(status, {
    "content-type": "application/json",
    ...headers,
  });
  response.end(JSON.stringify(body));
}

/**
 * The DMS backend as the agent sees it: the discovery documents, a `401` with
 * its challenge on `/dms/mcp` without a token, and an event stream it keeps
 * open on a POST with one.
 */
function answerAsTheDms(request: IncomingMessage, response: ServerResponse) {
  const path = new URL(request.url ?? "/", "http://backend.local").pathname;
  if (METADATA_PATHS.includes(path))
    return answerJson(response, 200, { resource: "metadata" });
  if (path !== "/dms/mcp") return answerJson(response, 200, {});
  if (!request.headers.authorization)
    return answerJson(
      response,
      401,
      { error: "unauthorized" },
      { "www-authenticate": 'Bearer resource_metadata="x"' },
    );
  if (request.method !== "POST") return answerJson(response, 200, {});
  response.writeHead(200, {
    "content-type": "text/event-stream",
    "mcp-session-id": "mcp-session-1",
  });
  response.write('event: message\ndata: {"jsonrpc":"2.0","id":1}\n\n');
  backendState.openStreams.push(response);
}

function registerMcpTests(frontend: Frontend): void {
  void it("forwards the agent's Authorization and MCP headers as sent, never the dashboard's session or cookie", async () => {
    const response = await fetch(`${frontend.url()}/dms/mcp`, {
      method: "DELETE",
      headers: {
        authorization: AGENT_TOKEN,
        cookie: frontend.cookie(),
        "mcp-session-id": "mcp-session-1",
        "mcp-protocol-version": "2025-06-18",
        "x-forwarded-for": "203.0.113.9",
      },
    });
    assert.equal(response.status, 200);
    await response.arrayBuffer();
    const [request] = backendState.received;
    assert.equal(request?.method, "DELETE");
    assert.equal(request?.url, "/dms/mcp");
    assert.equal(request?.headers.authorization, AGENT_TOKEN);
    assert.equal(request?.headers.cookie, undefined);
    assert.equal(request?.headers["mcp-session-id"], "mcp-session-1");
    assert.equal(request?.headers["mcp-protocol-version"], "2025-06-18");
    assert.equal(request?.headers["x-forwarded-for"], "127.0.0.1");
  });

  void it("sends no session to /dms/mcp for a signed-in browser without a token, and relays the backend's challenge", async () => {
    const response = await fetch(`${frontend.url()}/dms/mcp`, {
      method: "POST",
      headers: {
        cookie: frontend.cookie(),
        "content-type": "application/json",
      },
      body: "{}",
    });
    assert.equal(response.status, 401);
    assert.equal(
      response.headers.get("www-authenticate"),
      'Bearer resource_metadata="x"',
    );
    await response.arrayBuffer();
    const [request] = backendState.received;
    assert.equal(request?.headers.authorization, undefined);
    assert.equal(request?.headers.cookie, undefined);
  });

  void it("streams the event stream as the backend writes it, uncompressed, with its Mcp-Session-Id", async () => {
    const response = await fetch(`${frontend.url()}/dms/mcp`, {
      method: "POST",
      headers: {
        authorization: AGENT_TOKEN,
        accept: "application/json, text/event-stream",
        "accept-encoding": "br, gzip",
        "content-type": "application/json",
      },
      body: '{"jsonrpc":"2.0","id":1,"method":"initialize"}',
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("mcp-session-id"), "mcp-session-1");
    assert.equal(response.headers.get("content-encoding"), null);
    assert.ok(response.body);
    const reader = response.body.getReader();
    const first = await reader.read();
    assert.match(
      new TextDecoder().decode(first.value),
      /^event: message\ndata: /,
    );
    assert.equal(backendState.openStreams.at(-1)?.writableEnded, false);
    await reader.cancel();
  });
}

function registerDiscoveryTests(frontend: Frontend): void {
  void it("serves the OAuth discovery documents and endpoints on the dashboard's origin, from any site", async () => {
    for (const path of METADATA_PATHS) {
      const response = await fetch(`${frontend.url()}${path}`);
      assert.equal(response.status, 200, path);
      assert.deepEqual(await response.json(), { resource: "metadata" });
    }
    const token = await fetch(`${frontend.url()}/dms/oauth/token`, {
      method: "POST",
      headers: {
        cookie: frontend.cookie(),
        origin: "https://elsewhere.example",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: "grant_type=refresh_token&refresh_token=r&client_id=c",
    });
    assert.equal(token.status, 200);
    await token.arrayBuffer();
    assert.deepEqual(
      backendState.received.map((request) => request.url),
      [...METADATA_PATHS, "/dms/oauth/token"],
    );
    assert.ok(
      backendState.received.every(
        (request) => request.headers.authorization === undefined,
      ),
    );
  });

  void it("keeps the session on the DMS's other /dms paths", async () => {
    const response = await fetch(`${frontend.url()}/dms/sitelayout`, {
      headers: { cookie: frontend.cookie(), authorization: AGENT_TOKEN },
    });
    assert.equal(response.status, 200);
    await response.arrayBuffer();
    assert.equal(
      backendState.received[0]?.headers.authorization,
      SESSION_TOKEN,
    );
  });
}

void describe("a bearer proxy in front of the DMS's MCP server", () => {
  const previous = {
    backend: process.env.DMS_API_BASE_URL,
    proxies: process.env.DMS_BACKEND_PROXIES,
    secret: process.env.DMS_SESSION_SECRET,
  };
  const backend = createServer((request, response) => {
    backendState.received.push({
      method: request.method ?? "",
      url: request.url ?? "",
      headers: request.headers,
    });
    request.resume();
    request.on("end", () => answerAsTheDms(request, response));
  });
  const frontend = createServer();
  let frontendUrl = "";
  let cookie = "";

  before(async () => {
    await new Promise<void>((resolve) =>
      backend.listen(0, "127.0.0.1", resolve),
    );
    process.env.DMS_API_BASE_URL = `http://127.0.0.1:${addressOf(backend).port}`;
    process.env.DMS_BACKEND_PROXIES = JSON.stringify(PROXIES);
    process.env.DMS_SESSION_SECRET =
      "test-secret-with-at-least-thirty-two-characters";
    const { handleRequestSafely } = await import("../templates/vue/server.mjs");
    frontend.on("request", (request, response) => {
      void handleRequestSafely(request, response);
    });
    await new Promise<void>((resolve) =>
      frontend.listen(0, "127.0.0.1", resolve),
    );
    frontendUrl = `http://127.0.0.1:${addressOf(frontend).port}`;
    cookie = await sessionCookie();
  });

  beforeEach(() => {
    backendState.received = [];
  });

  after(() => {
    for (const stream of backendState.openStreams) stream.end();
    backendState.openStreams = [];
    for (const [name, value] of Object.entries({
      DMS_API_BASE_URL: previous.backend,
      DMS_BACKEND_PROXIES: previous.proxies,
      DMS_SESSION_SECRET: previous.secret,
    })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    frontend.close();
    frontend.closeAllConnections();
    backend.close();
    backend.closeAllConnections();
  });

  const visitor: Frontend = { url: () => frontendUrl, cookie: () => cookie };
  registerMcpTests(visitor);
  registerDiscoveryTests(visitor);
});
