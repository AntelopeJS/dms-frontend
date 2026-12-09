import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { delimiter } from "node:path";
import { describe, it } from "node:test";
import { installDeps } from "../src/workspace-setup";
import {
  envRecordingPnpm,
  recordedEnv,
} from "./fixtures/env-recording-pnpm.mts";
import { temporaryDirectory } from "./fixtures/temporary-directory.mts";

/**
 * The environment `installDeps` hands pnpm when the CLI runs with `env` over
 * its own, through a `pnpm` on `PATH` that records it.
 */
async function installEnv(
  env: Record<string, string>,
): Promise<Map<string, string>> {
  const bin = envRecordingPnpm();
  const workspace = temporaryDirectory("workspace-install-env-");
  const pathKey =
    Object.keys(process.env).find((key) => key.toUpperCase() === "PATH") ??
    "PATH";
  const saved = { ...process.env };
  Object.assign(process.env, env, {
    [pathKey]: `${bin}${delimiter}${process.env[pathKey] ?? ""}`,
  });
  try {
    await installDeps(workspace);
  } finally {
    for (const name of Object.keys(process.env))
      if (!Object.hasOwn(saved, name)) delete process.env[name];
    Object.assign(process.env, saved);
  }
  return recordedEnv(workspace);
}

void describe("the install of a generated workspace", () => {
  void it("leaves out the install settings a pnpm script exports, so the caller's shamefully-hoist does not flatten the workspace", async () => {
    const env = await installEnv({
      npm_config_shamefully_hoist: "true",
      pnpm_config_node_linker: "hoisted",
      npm_config_manage_package_manager_versions: "",
      npm_config_virtual_store_dir: "node_modules/.caller",
      pnpm_config_global_virtual_store_dir: "/caller/links",
    });
    assert.equal(env.has("npm_config_shamefully_hoist"), false);
    assert.equal(env.has("pnpm_config_node_linker"), false);
    assert.equal(env.has("npm_config_manage_package_manager_versions"), false);
    assert.equal(env.has("npm_config_virtual_store_dir"), false);
    assert.equal(env.has("pnpm_config_global_virtual_store_dir"), false);
  });

  void it("runs pnpm with an empty NODE_OPTIONS, so a caller's preload does not freeze its clock", async () => {
    const env = await installEnv({
      NODE_OPTIONS: "--max-old-space-size=1024",
    });
    assert.equal(env.get("node_options"), "");
  });

  void it("keeps the settings that reach and authenticate to a registry, and the rest of the environment", async () => {
    const credential = randomUUID();
    const env = await installEnv({
      npm_config_registry: "https://registry.example/",
      "npm_config_@scope:registry": "https://scoped.example/",
      npm_config__authtoken: credential,
      NPM_CONFIG_USERCONFIG: "/ci/.npmrc",
      npm_config_https_proxy: "http://proxy.example:3128",
      npm_config_store_dir: "/ci/store",
      pnpm_config_cache_dir: "/ci/cache",
      DMS_UNRELATED: "kept",
    });
    assert.equal(env.get("npm_config_registry"), "https://registry.example/");
    assert.equal(
      env.get("npm_config_@scope:registry"),
      "https://scoped.example/",
    );
    assert.equal(env.get("npm_config__authtoken"), credential);
    assert.equal(env.get("npm_config_userconfig"), "/ci/.npmrc");
    assert.equal(
      env.get("npm_config_https_proxy"),
      "http://proxy.example:3128",
    );
    assert.equal(env.get("npm_config_store_dir"), "/ci/store");
    assert.equal(env.get("pnpm_config_cache_dir"), "/ci/cache");
    assert.equal(env.get("dms_unrelated"), "kept");
    assert.equal(env.get("npm_config_update_notifier"), "false");
  });
});
