import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { CliProblem } from "@antelopejs/core/cli";
import { showPath } from "./output";
import { isNumber, isObjectLike, isText } from "./internal/guards";
import { isPlainObject } from "./internal/plain-object";

/**
 * Shared contract with the antelopejs core: `ajs project dev` writes
 * `.antelope/dev.json` at the project root, listing the endpoints each
 * server module actually bound (the api module may have fallen back to
 * another port when its configured one was busy). The file is only valid
 * while the process that wrote it is alive — a dead `pid` means the file
 * is an orphan left behind by a crash and must be ignored.
 */
export interface DevRegistryEndpoint {
  protocol: string;
  host: string;
  port: number;
}

export interface DevRegistry {
  pid: number;
  startedAt?: string;
  servers: Record<string, { endpoints: DevRegistryEndpoint[] }>;
}

export const DEV_REGISTRY_RELATIVE_PATH = join(".antelope", "dev.json");

export interface DiscoveredBackend {
  /** Antelope project root containing `.antelope/dev.json` */
  projectDir: string;
  registry: DevRegistry;
  backendUrl: string;
}

export interface DiscoveryOptions {
  /** Injectable for tests; defaults to a `process.kill(pid, 0)` probe */
  isPidAlive?: (pid: number) => boolean;
}

/** EPERM means the process exists but belongs to another user. */
function probePid(pid: number): "own" | "foreign" | "dead" {
  if (!Number.isInteger(pid) || pid <= 0) return "dead";
  try {
    process.kill(pid, 0);
    return "own";
  } catch (err: any) {
    return err?.code === "EPERM" ? "foreign" : "dead";
  }
}

export function isPidAlive(pid: number): boolean {
  return probePid(pid) !== "dead";
}

/**
 * Whether the process that wrote `file` still runs as `pid`. A process of
 * another user never wrote a file of the current user: the writer is dead
 * and its pid was given out again.
 */
function isWriterAlive(pid: number, file: string): boolean {
  const holder = probePid(pid);
  return holder === "foreign"
    ? statSync(file).uid !== process.geteuid?.()
    : holder === "own";
}

function isEndpoint(value: unknown): value is DevRegistryEndpoint {
  return (
    isPlainObject(value) &&
    isText(value.protocol) &&
    isText(value.host) &&
    isNumber(value.port)
  );
}

function isServer(value: unknown): value is DevRegistry["servers"][string] {
  return (
    isPlainObject(value) &&
    Array.isArray(value.endpoints) &&
    value.endpoints.every(isEndpoint)
  );
}

function isDevRegistry(value: unknown): value is DevRegistry {
  return (
    isPlainObject(value) &&
    isNumber(value.pid) &&
    (value.startedAt === undefined || isText(value.startedAt)) &&
    isPlainObject(value.servers) &&
    Object.values(value.servers).every(isServer)
  );
}

function parseRegistry(file: string): DevRegistry | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf-8"));
    return isDevRegistry(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The registry records the address the api server actually bound, which
 * is a wildcard (`0.0.0.0` / `::`) in the common bind-all setup — not a
 * reachable URL host (connecting to `0.0.0.0` fails on many Linux
 * setups). Discovery only ever finds same-machine backends, so loopback
 * is the right substitute. Bare IPv6 literals need brackets in a URL.
 */
export function buildBackendUrl(endpoint: DevRegistryEndpoint): string {
  let host = endpoint.host;
  if (host === "0.0.0.0" || host === "::" || host === "[::]") {
    host = "localhost";
  } else if (host.includes(":") && !host.startsWith("[")) {
    host = `[${host}]`;
  }
  return `${endpoint.protocol}://${host}:${endpoint.port}`;
}

/** A dev.json exists but another user of the machine wrote it. */
type UntrustedDiscovery = {
  status: "untrusted";
  projectDir: string;
  owner: number;
};

/** A dev.json exists but its writer is dead (orphan from a crash). */
type StaleDiscovery = { status: "stale"; projectDir: string; pid: number };

/** A live dev.json exists but declares no api endpoint. */
type NoApiEndpointDiscovery = { status: "no-api-endpoint"; projectDir: string };

/** A dev.json exists but cannot be parsed against the contract. */
type MalformedDiscovery = { status: "malformed"; projectDir: string };

export type DiscoveryResult =
  | { status: "found"; backend: DiscoveredBackend }
  | { status: "not-found" }
  | UntrustedDiscovery
  | StaleDiscovery
  | NoApiEndpointDiscovery
  | MalformedDiscovery;

const ROOT_UID = 0;

/**
 * The user other than the current one and root that owns the registry of
 * `projectDir` or the directory it is in. Links are not followed: a link to
 * a file of the current user belongs to whoever made the link. Windows
 * reports no owner.
 */
function foreignOwner(projectDir: string): number | undefined {
  const uid = process.geteuid?.();
  if (uid === undefined) return undefined;
  const registry = join(projectDir, DEV_REGISTRY_RELATIVE_PATH);
  return [dirname(registry), registry]
    .map((path) => lstatSync(path, { throwIfNoEntry: false })?.uid)
    .find((owner) => owner !== undefined && ![uid, ROOT_UID].includes(owner));
}

/**
 * Walk up from `cwd` to the filesystem root looking for an antelope
 * project that has a live dev registry. The first directory containing
 * `.antelope/dev.json` decides the outcome: a live registry with an api
 * endpoint wins; one of another user, or a stale, endpoint-less or
 * unparseable one is reported as such so the caller can print an actionable error (we deliberately
 * do NOT keep walking up past it — in a nested-projects setup, silently
 * falling through to a parent project's backend would connect the wrong
 * one for this cwd).
 */
export function discoverBackend(
  cwd: string,
  options: DiscoveryOptions = {},
): DiscoveryResult {
  const alive = options.isPidAlive ?? isWriterAlive;

  let dir = resolve(cwd);
  while (true) {
    const file = join(dir, DEV_REGISTRY_RELATIVE_PATH);
    if (existsSync(file)) {
      const owner = foreignOwner(dir);
      if (owner !== undefined) {
        return { status: "untrusted", projectDir: dir, owner };
      }
      const registry = parseRegistry(file);
      if (!registry) {
        return { status: "malformed", projectDir: dir };
      }
      if (!alive(registry.pid, file)) {
        return { status: "stale", projectDir: dir, pid: registry.pid };
      }
      const endpoint = registry.servers.api?.endpoints?.[0];
      if (!endpoint) {
        return { status: "no-api-endpoint", projectDir: dir };
      }
      return {
        status: "found",
        backend: {
          projectDir: dir,
          registry,
          backendUrl: buildBackendUrl(endpoint),
        },
      };
    }

    const parent = dirname(dir);
    if (parent === dir) return { status: "not-found" };
    dir = parent;
  }
}

/**
 * Human-readable explanation for every non-`found` outcome, shared by the
 * commands so the error reads the same everywhere.
 */
export function describeDiscoveryFailure(result: DiscoveryResult): CliProblem {
  switch (result.status) {
    case "not-found":
      return {
        title: "No backend URL provided and no running antelope project found",
        reason: `Searched for ${DEV_REGISTRY_RELATIVE_PATH} from the current directory upward.`,
        fixes: [
          "Run this command inside an antelope project started with 'ajs project dev'",
          "Or pass the backend explicitly with -b <url> (env: DMS_API_BASE_URL)",
        ],
      };
    case "untrusted":
      return {
        title: `Found ${showPath(join(result.projectDir, DEV_REGISTRY_RELATIVE_PATH))} but it belongs to another user (uid ${result.owner})`,
        reason:
          "The project it names would run its configuration as the current user.",
        fixes: [
          "Start the backend with 'ajs project dev' as the current user",
          "Or, when you trust that project, pass -b <url> and --project <dir>",
        ],
      };
    case "stale":
      return {
        title: `Found ${showPath(join(result.projectDir, DEV_REGISTRY_RELATIVE_PATH))} but its process (pid ${result.pid}) is no longer running`,
        fixes: [
          "Start the backend with 'ajs project dev', or pass -b <url> explicitly",
        ],
      };
    case "no-api-endpoint":
      return {
        title: `Found a running antelope project at ${showPath(result.projectDir)} but it exposes no 'api' server endpoint`,
        fixes: [
          "Make sure the api module is loaded, or pass -b <url> explicitly",
        ],
      };
    case "malformed":
      return {
        title: `Found ${showPath(join(result.projectDir, DEV_REGISTRY_RELATIVE_PATH))} but could not parse it`,
        fixes: [
          "Restart the backend with 'ajs project dev' to rewrite it, or pass -b <url> explicitly",
        ],
      };
    case "found":
      return { title: "" };
  }
}

/**
 * Shared contract with the DMS backend: a development instance writes its
 * bootstrap credential next to the dev registry so a build tool on the same
 * machine authenticates without anyone configuring a secret. A sibling file
 * rather than a key in `dev.json` because the antelope core owns that one and
 * rewrites it wholesale.
 *
 * Validated by `pid` for the same reason as the registry: a crashed backend
 * leaves an orphan whose secret no live instance would accept.
 */
export interface DevHandshake {
  pid: number;
  bootstrapSecret: string;
  updatedAt?: string;
}

export const DEV_HANDSHAKE_RELATIVE_PATH = join(".antelope", "dms-dev.json");

function isDevHandshake(
  value: unknown,
): value is Pick<DevHandshake, "pid" | "bootstrapSecret"> {
  return (
    isObjectLike(value) &&
    "pid" in value &&
    typeof value.pid === "number" &&
    "bootstrapSecret" in value &&
    typeof value.bootstrapSecret === "string" &&
    value.bootstrapSecret !== ""
  );
}

function parseHandshake(
  file: string,
): Pick<DevHandshake, "pid" | "bootstrapSecret"> | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf-8"));
    return isDevHandshake(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Read the credential a development backend published for `projectDir`.
 *
 * @param projectDir Antelope project root
 * @param options Injectable pid probe, for tests
 * @returns The credential, or undefined when absent, malformed or orphaned
 */
export function readDevBootstrapCredential(
  projectDir: string,
  options: DiscoveryOptions = {},
): string | undefined {
  const alive = options.isPidAlive ?? isWriterAlive;
  const file = join(projectDir, DEV_HANDSHAKE_RELATIVE_PATH);
  if (!existsSync(file)) return undefined;
  const handshake = parseHandshake(file);
  if (!handshake || !alive(handshake.pid, file)) return undefined;
  return handshake.bootstrapSecret;
}
