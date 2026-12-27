import * as assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ENV_FILE_NAMES, loadProjectEnv } from "../src/env-file";
import { temporaryDirectory } from "./fixtures/temporary-directory.mts";

function project(files: Record<string, string>): string {
  const dir = temporaryDirectory("dms-env-file-");
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content);
  }
  return dir;
}

void describe("project .env loading", () => {
  void it("reads .env.local before .env", () => {
    assert.deepEqual([...ENV_FILE_NAMES], [".env.local", ".env"]);
  });

  void it("fills variables the environment does not define", () => {
    const cwd = project({
      ".env": "DMS_API_BASE_URL=http://127.0.0.1:5010\nDMS_SESSION_SECRET=s\n",
    });
    const env: NodeJS.ProcessEnv = {};

    const loaded = loadProjectEnv({ cwd, env });

    assert.deepEqual(loaded, [join(cwd, ".env")]);
    assert.equal(env.DMS_API_BASE_URL, "http://127.0.0.1:5010");
    assert.equal(env.DMS_SESSION_SECRET, "s");
  });

  void it("reads the first variable after a byte order mark", () => {
    const cwd = project({ ".env": "\uFEFFPORT=3001\n" });
    const env: NodeJS.ProcessEnv = {};

    loadProjectEnv({ cwd, env });

    assert.equal(env.PORT, "3001");
  });

  void it("lets an environment variable win over the file", () => {
    const cwd = project({ ".env": "DMS_API_BASE_URL=http://from-file\n" });
    const env: NodeJS.ProcessEnv = { DMS_API_BASE_URL: "http://from-env" };

    loadProjectEnv({ cwd, env });

    assert.equal(env.DMS_API_BASE_URL, "http://from-env");
  });

  void it("treats a variable set to the empty string as set", () => {
    const cwd = project({ ".env": "DMS_BOOTSTRAP_SECRET=from-file\n" });
    const env: NodeJS.ProcessEnv = { DMS_BOOTSTRAP_SECRET: "" };

    loadProjectEnv({ cwd, env });

    assert.equal(env.DMS_BOOTSTRAP_SECRET, "");
  });

  void it("lets .env.local win over .env", () => {
    const cwd = project({
      ".env": "DMS_API_BASE_URL=http://shared\nPORT=3001\n",
      ".env.local": "DMS_API_BASE_URL=http://local\n",
    });
    const env: NodeJS.ProcessEnv = {};

    const loaded = loadProjectEnv({ cwd, env });

    assert.deepEqual(loaded, [join(cwd, ".env.local"), join(cwd, ".env")]);
    assert.equal(env.DMS_API_BASE_URL, "http://local");
    assert.equal(env.PORT, "3001");
  });

  void it("is a no-op in a directory without either file", () => {
    const cwd = project({});
    const env: NodeJS.ProcessEnv = {};

    assert.deepEqual(loadProjectEnv({ cwd, env }), []);
    assert.deepEqual(env, {});
  });

  void it("reports an unreadable file instead of failing the command", () => {
    const cwd = project({ ".env": "DMS_API_BASE_URL=http://kept\n" });
    mkdirSync(join(cwd, ".env.local"));
    const warnings: string[] = [];
    const env: NodeJS.ProcessEnv = {};

    const loaded = loadProjectEnv({
      cwd,
      env,
      onWarning: (message) => warnings.push(message),
    });

    assert.deepEqual(loaded, [join(cwd, ".env")]);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /Ignoring .*\.env\.local/);
    assert.equal(env.DMS_API_BASE_URL, "http://kept");
  });
});
