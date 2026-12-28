import { spawn } from "node:child_process";
import { createServer, type RequestListener } from "node:http";
import { resolve } from "node:path";
import type { TestContext } from "node:test";
import { addressOf } from "./net";

const READY = /Server ready on http:\/\/127\.0\.0\.1:(\d+)/;

/** The address of a backend that answers with `answer` until the test ends. */
export async function backendUrlOf(
  context: TestContext,
  answer: RequestListener,
): Promise<string> {
  const backend = createServer(answer);
  await new Promise<void>((settle) => backend.listen(0, "127.0.0.1", settle));
  context.after(() => {
    backend.closeAllConnections();
    backend.close();
  });
  return `http://127.0.0.1:${addressOf(backend).port}`;
}

/** What a test starts a production server with. */
export interface ServerSetup {
  /** The server's own file, that of the templates by default. */
  script?: string;
  /** A module Node loads before the server. */
  preload?: string;
  env?: NodeJS.ProcessEnv;
}

/** Starts a production server in a process of its own, stopped once the test ends. */
export async function startServer(
  context: TestContext,
  backendUrl: string,
  {
    script = resolve("templates/vue/server.mjs"),
    preload,
    env = {},
  }: ServerSetup = {},
) {
  const preloaded = preload ? ["--import", preload] : [];
  const server = spawn(process.execPath, [...preloaded, script], {
    env: {
      ...process.env,
      PORT: "0",
      HOST: "127.0.0.1",
      DMS_DEV: "",
      DMS_API_BASE_URL: backendUrl,
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = new Promise((settle) => server.once("exit", settle));
  context.after(async () => {
    server.kill();
    await exited;
  });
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
  return { port, output, exited };
}
