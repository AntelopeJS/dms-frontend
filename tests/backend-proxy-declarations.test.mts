import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, mock } from "node:test";
import { resolveBackendProxies } from "../templates/vue/server/backend-proxies.mjs";
import { loadServerModules } from "../templates/vue/server/module-server.mjs";
import {
  allowedPublicEndpoints,
  environmentBackendProxies,
  readDeclaredBackendProxies,
} from "../templates/vue/server/public-endpoints.mjs";

const ENTRIES = JSON.stringify([
  { path: "/media/**", auth: "none", maxBodyBytes: 1024 },
  "/media",
  5,
  true,
  null,
  ["/x"],
  { path: 5 },
  { auth: "none" },
  { path: "/a", auth: "cookie" },
  { path: "/b", auth: null },
  { path: "/c", maxBodyBytes: "1" },
  { path: "/d" },
]);

function withWarnings<T>(run: () => T) {
  const warn = mock.method(console, "warn", () => undefined);
  try {
    const result = run();
    return {
      result,
      warnings: warn.mock.calls.map(({ arguments: [message] }) =>
        String(message),
      ),
    };
  } finally {
    warn.mock.restore();
  }
}

void describe("backend proxy declarations of DMS_BACKEND_PROXIES", () => {
  void it("keep the entries that name a path, with the variable as their declarer", () => {
    const { result, warnings } = withWarnings(() =>
      environmentBackendProxies(ENTRIES),
    );
    assert.deepEqual(result, [
      {
        path: "/media/**",
        auth: "none",
        maxBodyBytes: 1024,
        module: "DMS_BACKEND_PROXIES",
      },
      { path: "/d", module: "DMS_BACKEND_PROXIES" },
    ]);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /^Ignoring 10 entries of DMS_BACKEND_PROXIES/);
  });

  void it("reach the routing with the same proxies as before", () => {
    const { result: manifest } = withWarnings(() =>
      environmentBackendProxies(ENTRIES),
    );
    const resolved = resolveBackendProxies([], manifest, () => undefined);
    assert.deepEqual(
      resolved.map((proxy) => [proxy.path, proxy.auth, proxy.maxBodyBytes]),
      [
        ["/d", "session", undefined],
        ["/media/**", "none", 1024],
      ],
    );
  });

  void it("are ignored whole, with a reason, when they are not a JSON array", () => {
    for (const declaration of ["{}", "abc", "5", "null"]) {
      const { result, warnings } = withWarnings(() =>
        environmentBackendProxies(declaration),
      );
      assert.deepEqual(result, [], declaration);
      assert.deepEqual(warnings, [
        "Ignoring DMS_BACKEND_PROXIES: not a JSON array",
      ]);
    }
  });
});

void describe("a workspace without built server modules", () => {
  void it("warns about a declaration once, not on every request, until the environment changes", async (context) => {
    const previous = process.env.DMS_BACKEND_PROXIES;
    context.after(() => {
      if (previous === undefined) delete process.env.DMS_BACKEND_PROXIES;
      else process.env.DMS_BACKEND_PROXIES = previous;
    });
    const warn = context.mock.method(console, "warn", () => undefined);
    const proxiesOf = async (declaration: string) => {
      process.env.DMS_BACKEND_PROXIES = declaration;
      const { proxies } = await loadServerModules(undefined);
      return proxies.map(({ path }) => path);
    };
    assert.deepEqual(await proxiesOf(ENTRIES), ["/d", "/media/**"]);
    assert.equal(warn.mock.callCount(), 1);
    assert.deepEqual(await proxiesOf(ENTRIES), ["/d", "/media/**"]);
    assert.equal(warn.mock.callCount(), 1);
    assert.deepEqual(await proxiesOf('["/x",{"path":"/x"}]'), ["/x"]);
    assert.equal(warn.mock.callCount(), 2);
  });
});

void describe("the endpoints of DMS_PUBLIC_ENDPOINTS", () => {
  void it("are ignored whole, with a reason, when they are not a JSON array", () => {
    for (const declaration of ["{}", "abc", "5", "null"]) {
      const { result, warnings } = withWarnings(() =>
        allowedPublicEndpoints(declaration, []),
      );
      assert.deepEqual(result, [], declaration);
      assert.deepEqual(warnings, [
        "Ignoring DMS_PUBLIC_ENDPOINTS: not a JSON array",
      ]);
    }
  });
});

void describe("backend proxy declarations of the generated manifest file", () => {
  function declared(text: string) {
    const dir = mkdtempSync(join(tmpdir(), "dms-declared-proxies-"));
    try {
      const file = join(dir, "generated-public-endpoints.json");
      writeFileSync(file, text);
      return withWarnings(() => readDeclaredBackendProxies(file));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  void it("keep the entries that name a path and say which module declared them", () => {
    const { result, warnings } = declared(
      JSON.stringify({
        proxies: [
          { module: "media", path: "/media/**", auth: "none" },
          { path: "/open" },
          { module: 5, path: "/x" },
          { module: "bad", path: "/y", auth: "cookie" },
          null,
          "/z",
        ],
      }),
    );
    assert.deepEqual(result, [
      { module: "media", path: "/media/**", auth: "none" },
      { path: "/open" },
    ]);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /^Ignoring 4 entries of the generated manifest/);
  });

  void it("declare no proxy when the file is missing, broken or holds no list", () => {
    for (const text of ["", "{", "[]", "{}", '{"proxies":"/x"}', "null"]) {
      const { result, warnings } = declared(text);
      assert.deepEqual(result, [], text);
      assert.deepEqual(warnings, [], text);
    }
  });
});
