import * as assert from "node:assert/strict";
import { connect, createServer, Server } from "node:net";
import { describe, it } from "node:test";
import { reserveFreePort, reservePort } from "../src/ports";
import { boundAddress } from "./helpers/net";

function occupyPort(port = 0): Promise<{ server: Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen({ port }, () => {
      const address = boundAddress(server);
      if (address === undefined) {
        reject(new Error("No address"));
        return;
      }
      resolve({ server, port: address.port });
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

function refuseToListen(this: Server): Server {
  const refusal = Object.assign(new Error("listen EACCES"), { code: "EACCES" });
  queueMicrotask(() => this.emit("error", refusal));
  return this;
}

void describe("reserveFreePort", () => {
  void it("reports the port the system picked when asked for port 0", async () => {
    const reserved = await reserveFreePort(0, 0);
    try {
      assert.notEqual(reserved.port, 0);
      assert.ok(reserved.port > 0);
      assert.equal(reserved.isFallback, false);
    } finally {
      await reserved.release();
    }
  });

  void it("returns the requested port when it is free", async () => {
    const { server, port } = await occupyPort();
    await closeServer(server);
    const reserved = await reserveFreePort(port);
    try {
      assert.equal(reserved.port, port);
      assert.equal(reserved.isFallback, false);
    } finally {
      await reserved.release();
    }
  });

  void it("falls back to a later port when the requested one is busy", async () => {
    const { server, port } = await occupyPort();
    try {
      const reserved = await reserveFreePort(port);
      try {
        assert.notEqual(reserved.port, port);
        assert.ok(reserved.port > port && reserved.port <= port + 20);
        assert.equal(reserved.isFallback, true);
      } finally {
        await reserved.release();
      }
    } finally {
      await closeServer(server);
    }
  });

  void it("holds the port until release() is called", async () => {
    const { server, port } = await occupyPort();
    await closeServer(server);

    const first = await reserveFreePort(port);
    const second = await reserveFreePort(port);
    try {
      assert.equal(first.port, port);
      assert.notEqual(second.port, port);
    } finally {
      await second.release();
    }

    await first.release();
    const again = await reserveFreePort(port);
    try {
      assert.equal(again.port, port);
    } finally {
      await again.release();
    }
  });

  void it("releases the port while a client is still connected to it", async () => {
    const { server, port } = await occupyPort();
    await closeServer(server);
    const held = await reserveFreePort(port);

    const client = connect(held.port, "127.0.0.1");
    client.on("error", () => {});
    await new Promise<void>((resolve) => client.once("connect", resolve));
    try {
      const outcome = await Promise.race([
        held.release().then(() => "released"),
        new Promise<string>((resolve) => {
          setTimeout(() => resolve("still pending"), 2000).unref();
        }),
      ]);
      assert.equal(outcome, "released");

      const again = await reserveFreePort(held.port, 0);
      await again.release();
    } finally {
      client.destroy();
    }
  });

  void it("throws when no port is free within the range", async () => {
    const { server, port } = await occupyPort();
    try {
      await assert.rejects(
        () => reserveFreePort(port, 0),
        /No free port found between/,
      );
    } finally {
      await closeServer(server);
    }
  });

  void it("clamps the probe range to the TCP maximum", async () => {
    try {
      const reserved = await reserveFreePort(65530, 20);
      try {
        assert.ok(reserved.port <= 65535);
      } finally {
        await reserved.release();
      }
    } catch (err) {
      assert.ok(err instanceof Error, "the probe range failed with an error");
      assert.match(err.message, /between 65530 and 65535/);
    }
  });
});

void describe("reservePort", () => {
  void it("holds the requested port until release() is called", async () => {
    const { server, port } = await occupyPort();
    await closeServer(server);

    const held = await reservePort(port);
    assert.equal(held?.port, port);
    assert.equal(await reservePort(port), undefined);

    await held?.release();
    const again = await reservePort(port);
    assert.equal(again?.port, port);
    await again?.release();
  });

  void it("tells a port that needs privileges from a busy one", async (context) => {
    context.mock.method(Server.prototype, "listen", refuseToListen);
    const refused = /cannot listen on 0\.0\.0\.0:80/;
    await assert.rejects(reservePort(80), refused);
    await assert.rejects(reserveFreePort(80), refused);
  });

  void it("moves on from a port the system keeps for itself, as Windows does", async (context) => {
    const listen = context.mock.method(Server.prototype, "listen");
    listen.mock.mockImplementationOnce(refuseToListen);
    const reserved = await reserveFreePort(3100);
    await reserved.release();
    assert.equal(reserved.isFallback, true);
  });

  void it("does not move to another port when the requested one is busy", async () => {
    const { server, port } = await occupyPort();
    try {
      assert.equal(await reservePort(port), undefined);
    } finally {
      await closeServer(server);
    }
  });
});
