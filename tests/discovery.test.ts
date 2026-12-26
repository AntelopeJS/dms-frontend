import * as assert from "node:assert/strict";
import {
  chownSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  buildBackendUrl,
  type DevRegistry,
  discoverBackend,
} from "../src/discovery";
import { isText } from "./helpers/guards";

const alive = () => true;
const dead = () => false;

function makeProject(registry?: DevRegistry | string) {
  const root = mkdtempSync(join(tmpdir(), "dms-discovery-"));
  cleanupDirs.push(root);
  const nested = join(root, "apps", "frontend");
  mkdirSync(nested, { recursive: true });
  if (registry !== undefined) {
    mkdirSync(join(root, ".antelope"), { recursive: true });
    writeFileSync(
      join(root, ".antelope", "dev.json"),
      isText(registry) ? registry : JSON.stringify(registry, null, 2),
    );
  }
  return { root, nested };
}

const cleanupDirs: string[] = [];
after(() => {
  for (const dir of cleanupDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const validRegistry: DevRegistry = {
  pid: process.pid,
  startedAt: "2026-06-12T10:00:00Z",
  servers: {
    api: {
      endpoints: [{ protocol: "http", host: "localhost", port: 5011 }],
    },
  },
};

void describe("discoverBackend", () => {
  void it("finds the registry by walking up from a nested cwd", () => {
    const { root, nested } = makeProject(validRegistry);
    const result = discoverBackend(nested, { isPidAlive: alive });
    assert.equal(result.status, "found");
    if (result.status === "found") {
      assert.equal(result.backend.projectDir, root);
      assert.equal(result.backend.backendUrl, "http://localhost:5011");
      assert.equal(result.backend.registry.pid, process.pid);
    }
  });

  void it("returns not-found when no dev.json exists up the tree", () => {
    const { nested } = makeProject(undefined);
    const result = discoverBackend(nested, { isPidAlive: alive });
    assert.equal(result.status, "not-found");
  });

  void it("reports a stale registry when the writer pid is dead", () => {
    const { root, nested } = makeProject(validRegistry);
    const result = discoverBackend(nested, { isPidAlive: dead });
    assert.equal(result.status, "stale");
    if (result.status === "stale") {
      assert.equal(result.projectDir, root);
      assert.equal(result.pid, process.pid);
    }
  });

  void it("reports a live registry without an api endpoint", () => {
    const { root, nested } = makeProject({
      pid: process.pid,
      servers: { other: { endpoints: [] } },
    });
    const result = discoverBackend(nested, { isPidAlive: alive });
    assert.equal(result.status, "no-api-endpoint");
    if (result.status === "no-api-endpoint") {
      assert.equal(result.projectDir, root);
    }
  });

  void it("reports a malformed dev.json instead of falling through to a parent", () => {
    const { root, nested } = makeProject("{not json");
    const result = discoverBackend(nested, { isPidAlive: alive });
    assert.equal(result.status, "malformed");
    if (result.status === "malformed") {
      assert.equal(result.projectDir, root);
    }
  });

  void it("reports a dev.json that breaks the contract as malformed", () => {
    const endpoint = { protocol: "http", host: "localhost", port: 5011 };
    const pid = process.pid;
    for (const broken of [
      null,
      5,
      [],
      "abc",
      { pid: "1", servers: {} },
      { pid, servers: [] },
      { pid, servers: { api: 5 } },
      { pid, servers: { api: {} } },
      { pid, servers: { api: { endpoints: "abc" } } },
      { pid, servers: { api: { endpoints: ["abc"] } } },
      { pid, servers: { api: { endpoints: [{ ...endpoint, port: "5011" }] } } },
      { pid, servers: { api: { endpoints: [{ protocol: "http", port: 1 }] } } },
      { pid, servers: { api: { endpoints: [endpoint, 5] } } },
      { pid, startedAt: 5, servers: { api: { endpoints: [endpoint] } } },
      { pid, servers: { api: { endpoints: [endpoint] }, web: 5 } },
    ]) {
      const { nested } = makeProject(JSON.stringify(broken));
      const result = discoverBackend(nested, { isPidAlive: alive });
      assert.equal(result.status, "malformed", JSON.stringify(broken));
    }
  });

  void it("finds the api endpoint among other servers", () => {
    const { nested } = makeProject({
      pid: process.pid,
      servers: {
        web: { endpoints: [] },
        api: {
          endpoints: [
            { protocol: "https", host: "::1", port: 5011 },
            { protocol: "http", host: "localhost", port: 5012 },
          ],
        },
      },
    });
    const result = discoverBackend(nested, { isPidAlive: alive });
    assert.equal(result.status, "found");
    if (result.status === "found") {
      assert.equal(result.backend.backendUrl, "https://[::1]:5011");
      assert.deepEqual(Object.keys(result.backend.registry.servers), [
        "web",
        "api",
      ]);
    }
  });

  void it("normalizes wildcard bind hosts to localhost and brackets IPv6", () => {
    assert.equal(
      buildBackendUrl({ protocol: "http", host: "0.0.0.0", port: 5010 }),
      "http://localhost:5010",
    );
    assert.equal(
      buildBackendUrl({ protocol: "http", host: "::", port: 5010 }),
      "http://localhost:5010",
    );
    assert.equal(
      buildBackendUrl({ protocol: "http", host: "::1", port: 5010 }),
      "http://[::1]:5010",
    );
    assert.equal(
      buildBackendUrl({ protocol: "http", host: "192.168.1.10", port: 5010 }),
      "http://192.168.1.10:5010",
    );
  });
});

void describe("the user behind a registry", () => {
  void it(
    "refuses a registry another user wrote",
    {
      skip: process.platform === "win32",
    },
    (context) => {
      const { root, nested } = makeProject(validRegistry);
      const { uid } = statSync(root);
      const owner = uid === 0 ? 12345 : uid;
      if (uid === 0)
        chownSync(join(root, ".antelope", "dev.json"), owner, owner);
      const { geteuid } = process;
      context.after(() => (process.geteuid = geteuid));
      process.geteuid = () => owner + 1;
      assert.deepEqual(discoverBackend(nested, { isPidAlive: alive }), {
        status: "untrusted",
        projectDir: root,
        owner,
      });
    },
  );

  void it(
    "ignores a registry whose pid now names another user's process",
    {
      skip: process.platform === "win32" || process.geteuid?.() === 0,
    },
    () => {
      const initPid = 1;
      const { nested } = makeProject({ ...validRegistry, pid: initPid });
      assert.equal(discoverBackend(nested).status, "stale");
    },
  );
});
