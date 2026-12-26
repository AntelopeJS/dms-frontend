import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { after, before, describe, it } from "node:test";
import "./fixtures/dms-backend-proxies.mts";
import { addressOf } from "./helpers/net";

const INLINE = 'inline; filename="upload"';

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${addressOf(server).port}`;
}

void describe("files the backend serves through the proxy", () => {
  let answer: Record<string, string> = {};
  let frontendUrl = "";
  const previousBackend = process.env.DMS_API_BASE_URL;
  const servers: Server[] = [];

  before(async () => {
    const backend = createServer((_request, response) => {
      response.writeHead(200, answer);
      response.end("body");
    });
    process.env.DMS_API_BASE_URL = await listen(backend);
    const { handleRequestSafely } = await import("../templates/vue/server.mjs");
    const frontend = createServer(handleRequestSafely);
    frontendUrl = await listen(frontend);
    servers.push(backend, frontend);
  });

  after(() => {
    for (const server of servers) server.close();
    if (previousBackend === undefined) delete process.env.DMS_API_BASE_URL;
    else process.env.DMS_API_BASE_URL = previousBackend;
  });

  async function isolation(headers: Record<string, string>) {
    answer = headers;
    const response = await fetch(`${frontendUrl}/api/files/1`);
    assert.equal(await response.text(), "body");
    return [
      response.headers.get("content-security-policy"),
      response.headers.get("x-content-type-options"),
    ];
  }

  void it("sandboxes a stored file whatever type it declares", async () => {
    for (const type of [
      "text/html",
      "TEXT/HTML; charset=utf-8",
      "image/svg+xml",
      "application/xhtml+xml",
      "multipart/x-mixed-replace; boundary=x",
      "application/pdf, text/html",
      "application/pdf; a=b, text/html",
      "video/mp4, text/html",
      "image/png",
    ])
      assert.deepEqual(
        await isolation({
          "content-type": type,
          "content-disposition": INLINE,
        }),
        ["sandbox", "nosniff"],
        type,
      );
    assert.deepEqual(await isolation({ "content-type": "image/svg+xml" }), [
      "sandbox",
      "nosniff",
    ]);
  });

  void it("leaves a PDF, a video and a sound to the browser's viewers", async () => {
    for (const type of [
      "application/pdf",
      "application/pdf; charset=binary",
      "video/mp4",
      'audio/ogg; codecs="opus"',
    ])
      assert.deepEqual(
        await isolation({
          "content-type": type,
          "content-disposition": INLINE,
        }),
        [null, "nosniff"],
        type,
      );
  });

  void it("leaves an answer that is not a file without a policy", async () => {
    for (const type of ["application/json", "text/html"])
      assert.deepEqual(await isolation({ "content-type": type }), [
        null,
        "nosniff",
      ]);
  });

  void it("keeps the policy the backend states", async () => {
    assert.deepEqual(
      await isolation({
        "content-type": "text/html",
        "content-disposition": INLINE,
        "content-security-policy": "default-src 'none'",
      }),
      ["default-src 'none'", "nosniff"],
    );
  });
});
