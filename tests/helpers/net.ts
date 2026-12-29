import assert from "node:assert/strict";
import type { AddressInfo, Server } from "node:net";

function isAddressInfo(
  address: ReturnType<Server["address"]>,
): address is AddressInfo {
  return typeof address === "object" && address !== null;
}

/** Where a server that listens on a TCP port is bound. */
export function addressOf(server: Server): AddressInfo {
  const address = server.address();
  assert.ok(isAddressInfo(address));
  return address;
}

/** Binds `server` to a free loopback port and returns that port. */
export async function listenPort(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return addressOf(server).port;
}

/** Where a server is bound, or nothing when it listens on a pipe or not at all. */
export function boundAddress(server: Server): AddressInfo | undefined {
  const address = server.address();
  return isAddressInfo(address) ? address : undefined;
}

/** Request options that send a streamed body: Node's `fetch` needs `duplex: "half"`, which the DOM `RequestInit` type does not list. */
export function streamedBody(
  init: RequestInit & { body: ReadableStream },
): RequestInit {
  const streamed = { ...init, duplex: "half" };
  return streamed;
}
