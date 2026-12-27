import { createServer, type Server } from "node:net";
import { CliError, type CliProblem } from "@antelopejs/core/cli";
import { isObjectLike } from "./internal/guards";

/**
 * How many consecutive ports we try after the requested one before
 * giving up.
 */
export const PORT_FALLBACK_RANGE = 20;

export const MAX_TCP_PORT = 65535;

/**
 * A port we are actively holding with a bound socket. Keeping the socket
 * open between the probe and the hand-off to the frontend server
 * shrinks the bind-probe-then-use race to the instant between
 * `release()` and the server's own bind — instead of spanning the whole
 * manifest fetch and workspace setup.
 */
export interface ReservedPort {
  port: number;
  /** Close the holding socket; call right before the real user binds. */
  release: () => Promise<void>;
}

/** Why a server could not listen. */
export interface ListenError {
  code?: string;
  message: string;
  host: string;
  port: number;
}

/** What the CLI says when the server could not listen. */
export function describeListenError(error: ListenError): CliProblem {
  const { code, host, port } = error;
  if (code === "EADDRINUSE") {
    return {
      title: `Port ${port} is already in use`,
      reason: `Another process is listening on ${host}:${port}.`,
      fixes: ["Stop it, or pass another port: -p <port>"],
    };
  }
  if (code === "EADDRNOTAVAIL") {
    return {
      title: `The server cannot listen on ${host}:${port}`,
      reason: `${host} is not an address of this machine.`,
      fixes: ["Set HOST to one of its addresses, or unset it"],
    };
  }
  if (code === "EACCES") {
    return {
      title: `The server cannot listen on ${host}:${port}`,
      reason:
        port < 1024
          ? "Permission denied: ports below 1024 need elevated privileges."
          : "Permission denied: the system keeps this port for itself.",
      fixes: ["Pass another port, above 1023: -p <port>"],
    };
  }
  return {
    title: `The server cannot listen on ${host}:${port}`,
    reason: error.message,
  };
}

/**
 * Bind without a host so a process listening on
 * any interface counts as a conflict.
 *
 * The holder only reserves the port: it drops every connection it accepts.
 * `server.close()` waits for the accepted connections to end, so a client
 * left connected to the held port (a browser tab, a startup probe) would
 * otherwise keep `release()` pending and the frontend server would never
 * start.
 */
function tryListen(port: number): Promise<Server | undefined> {
  return new Promise((resolve, reject) => {
    const server = createServer((socket) => socket.destroy());
    server.unref();
    server.once("error", (error: NodeJS.ErrnoException) => {
      const { code, message } = error;
      if (code === "EADDRINUSE") return resolve(undefined);
      const problem = { code, message, host: "0.0.0.0", port };
      reject(new CliError(describeListenError(problem)));
    });
    server.listen({ port }, () => resolve(server));
  });
}

/**
 * Reserve the port the dev server should use: the requested port if free,
 * otherwise the next free one up to `preferred + range` (clamped to the
 * TCP maximum). We probe ourselves instead of letting the frontend server fall back
 * silently — ajs dms must know the real port, since it is sent to the
 * backend as the manifest's `clientUrl`.
 *
 * @returns The reservation, with `isFallback` true when `preferred` was busy or refused.
 * Port 0 never falls back: the system picks a free port for it.
 */
export async function reserveFreePort(
  preferred: number,
  range: number = PORT_FALLBACK_RANGE,
): Promise<ReservedPort & { isFallback: boolean }> {
  const end = Math.min(preferred + range, MAX_TCP_PORT);
  let refusal: unknown;
  for (let port = preferred; port <= end; port++) {
    try {
      const reserved = await reservePort(port);
      if (reserved) return { ...reserved, isFallback: port !== preferred };
    } catch (error) {
      refusal ??= error;
    }
  }
  if (refusal) throw refusal;
  throw new CliError({
    title: `No free port found between ${preferred} and ${end}`,
    fixes: ["Free one of these ports, or pass another one: -p <port>"],
  });
}

function listeningPort(server: Server): number {
  const address = server.address();
  if (!isObjectLike(address))
    throw new Error("The reserved server does not listen on a TCP port");
  return address.port;
}

/**
 * Reserve exactly `port`, for a server that must not move elsewhere: the
 * production server's port is the one the deployment routes traffic to.
 *
 * @returns The reservation, or undefined when the port is in use
 */
export async function reservePort(
  port: number,
): Promise<ReservedPort | undefined> {
  const server = await tryListen(port);
  if (!server) return undefined;
  return {
    port: listeningPort(server),
    release: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
      }),
  };
}
