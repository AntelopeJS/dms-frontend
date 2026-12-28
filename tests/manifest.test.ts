import * as assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { CliError } from "@antelopejs/core/cli";
import {
  BackendResponseError,
  BackendUnreachableError,
  describeManifestVersion,
  fetchManifest,
  type Manifest,
  type ManifestCacheUse,
  ManifestRefusedError,
  ManifestUnauthorizedError,
  resolveManifest,
} from "../src/common";
import { problemText } from "./fixtures/memory-ui";
import { OWN_PACKAGE } from "./helpers/own-package";
import { typeErrors } from "./helpers/type-check";
import {
  closeServer,
  frontendManifest,
  startBackend,
} from "./helpers/manifest-backend";

const manifest: Manifest = { modules: [] };

async function closedBackendUrl(): Promise<string> {
  const { server, baseUrl } = await startBackend();
  await closeServer(server);
  return baseUrl;
}

function registerQueryAndVersionTests(): void {
  void it("passes clientUrl as a query parameter", async () => {
    const { server, baseUrl, requests } = await startBackend();
    try {
      const result = await fetchManifest(baseUrl, "http://localhost:3002");
      assert.deepEqual(result, manifest);
      assert.equal(requests.length, 1);
      const url = new URL(requests[0], baseUrl);
      assert.equal(url.pathname, "/dms/frontend");
      assert.equal(url.searchParams.get("renderer"), "vue");
      assert.equal(url.searchParams.get("rendererVersion"), "3");
      assert.equal(url.searchParams.get("clientUrl"), "http://localhost:3002");
    } finally {
      await closeServer(server);
    }
  });

  void it("omits clientUrl when not provided", async () => {
    const { server, baseUrl, requests } = await startBackend();
    try {
      await fetchManifest(baseUrl);
      assert.equal(requests[0], "/dms/frontend?renderer=vue&rendererVersion=3");
    } finally {
      await closeServer(server);
    }
  });

  void it("drops the trailing slash, the query and the fragment of the backend url, keeping its path", async () => {
    const { server, baseUrl, requests } = await startBackend();
    try {
      await fetchManifest(`${baseUrl}/`);
      await fetchManifest(`${baseUrl}/api//`);
      await fetchManifest(`${baseUrl}?x=1`);
      await fetchManifest(`${baseUrl}/api/?x=/1#top`);
      assert.deepEqual(requests, [
        "/dms/frontend?renderer=vue&rendererVersion=3",
        "/api/dms/frontend?renderer=vue&rendererVersion=3",
        "/dms/frontend?renderer=vue&rendererVersion=3",
        "/api/dms/frontend?renderer=vue&rendererVersion=3",
      ]);
    } finally {
      await closeServer(server);
    }
  });

  void it("requests and validates Vue manifests", async () => {
    const previousModules = frontendManifest.modules;
    frontendManifest.modules = [
      {
        name: "vue-module",
        priority: 0,
        renderer: { name: "vue", version: "3" },
      },
    ];
    const { server, baseUrl, requests } = await startBackend();
    try {
      await fetchManifest(baseUrl);
      assert.equal(requests[0], "/dms/frontend?renderer=vue&rendererVersion=3");
    } finally {
      frontendManifest.modules = previousModules;
      await closeServer(server);
    }
  });

  void it("does not fall back when the frontend endpoint is missing", async () => {
    const { server, baseUrl, requests } = await startBackend(404);
    try {
      await assert.rejects(
        () => fetchManifest(baseUrl),
        (err: Error) => {
          assert.ok(err instanceof BackendResponseError);
          assert.equal(
            problemText(err),
            [
              "✖ The DMS backend did not serve the frontend manifest (HTTP 404 Not Found)",
              `  ${baseUrl}/dms/frontend answered 404.`,
              "  → Check that -b <url> points at a DMS backend running @antelopejs/dms",
              "",
            ].join("\n"),
          );
          return true;
        },
      );
      assert.deepEqual(requests, [
        "/dms/frontend?renderer=vue&rendererVersion=3",
      ]);
    } finally {
      await closeServer(server);
    }
  });

  void it("fails closed when the backend protocol version is unsupported", async () => {
    const previousVersion = frontendManifest.version;
    frontendManifest.version = 3;
    const { server, baseUrl } = await startBackend();
    try {
      await assert.rejects(
        () => fetchManifest(baseUrl),
        /serves frontend manifest version 3, which @antelopejs\/dms-frontend \S+ cannot read/,
      );
    } finally {
      frontendManifest.version = previousVersion;
      await closeServer(server);
    }
  });
}

function registerVersionMessageAndRendererTests(): void {
  void it("says which side to upgrade for a manifest of another version", () => {
    assert.equal(
      problemText(new ManifestRefusedError(describeManifestVersion(3))),
      [
        `✖ The backend serves frontend manifest version 3, which @antelopejs/dms-frontend ${OWN_PACKAGE.version} cannot read`,
        "  This loader reads version 2; the backend's @antelopejs/dms is newer than this loader.",
        "  → Upgrade the loader (ajs update dms) to a release that reads version 3",
        "",
      ].join("\n"),
    );
    assert.match(
      problemText(new ManifestRefusedError(describeManifestVersion(1))),
      /older than this loader\.\n {2}→ Upgrade @antelopejs\/dms on the backend, or use a @antelopejs\/dms-frontend release that reads version 1\n$/,
    );
    assert.match(
      problemText(new ManifestRefusedError(describeManifestVersion(undefined))),
      /^✖ The backend served a frontend manifest without a protocol version\n/,
    );
  });

  void it("takes the version a manifest states, or none, and nothing else", () => {
    const call = (argument: string) =>
      typeErrors(
        `import { describeManifestVersion } from "../src/common";\ndescribeManifestVersion(${argument});\n`,
      );
    assert.deepEqual(call("2"), []);
    assert.deepEqual(call("undefined"), []);
    const [text, ...moreText] = call('"2"');
    assert.deepEqual(moreText, []);
    assert.match(
      text ?? "",
      /^TS2345: Argument of type 'string' is not assignable to parameter of type 'number/,
    );
    const [none, ...moreNone] = call("null");
    assert.deepEqual(moreNone, []);
    assert.match(
      none ?? "",
      /^TS2345: Argument of type 'null' is not assignable to parameter of type 'number/,
    );
  });

  void it("says the backend failed on a 5xx, and where to look", async () => {
    const { server, baseUrl } = await startBackend(500);
    try {
      await assert.rejects(
        () => fetchManifest(baseUrl),
        (err: Error) => {
          assert.ok(err instanceof BackendResponseError);
          assert.equal(
            problemText(err),
            [
              "✖ The DMS backend failed to serve the frontend manifest (HTTP 500 Internal Server Error)",
              `  ${baseUrl}/dms/frontend answered 500: the backend failed on the request.`,
              "  → Check the backend logs (the `ajs project dev` output for a local backend), then run again",
              "",
            ].join("\n"),
          );
          return true;
        },
      );
    } finally {
      await closeServer(server);
    }
  });

  void it("fails closed when the backend includes a mismatched renderer", async () => {
    const previousModules = frontendManifest.modules;
    frontendManifest.modules = [
      {
        name: "wrong",
        priority: 0,
        renderer: { name: "react", version: "19" },
      },
    ];
    const { server, baseUrl } = await startBackend();
    try {
      await assert.rejects(
        () => fetchManifest(baseUrl),
        /incompatible renderer/,
      );
    } finally {
      frontendManifest.modules = previousModules;
      await closeServer(server);
    }
  });

  void it("presents the bootstrap credential when it has one", async () => {
    const { server, baseUrl, headers } = await startBackend();
    try {
      await fetchManifest(baseUrl, undefined, "the-secret");
      assert.equal(headers[0]["x-dms-bootstrap"], "the-secret");
    } finally {
      await closeServer(server);
    }
  });

  void it("sends no credential header when it has none", async () => {
    const { server, baseUrl, headers } = await startBackend();
    try {
      await fetchManifest(baseUrl);
      assert.equal(headers[0]["x-dms-bootstrap"], undefined);
    } finally {
      await closeServer(server);
    }
  });
}

function registerCredentialAndNetworkTests(): void {
  void it("reports a refused credential distinctly, naming the fix", async () => {
    const { server, baseUrl } = await startBackend(401);
    try {
      await assert.rejects(
        () => fetchManifest(baseUrl, undefined, "wrong"),
        (err: Error) => {
          assert.ok(err instanceof ManifestUnauthorizedError);
          assert.match(problemText(err), /→ .*DMS_BOOTSTRAP_SECRET/);
          return true;
        },
      );
    } finally {
      await closeServer(server);
    }
  });

  void it("reports a forbidden response as a refused credential too", async () => {
    const { server, baseUrl } = await startBackend(403);
    try {
      await assert.rejects(
        () => fetchManifest(baseUrl),
        (err: Error) => err instanceof ManifestUnauthorizedError,
      );
    } finally {
      await closeServer(server);
    }
  });

  void it("names a missing credential apart from a refused one", async () => {
    const { server, baseUrl } = await startBackend(401);
    try {
      await assert.rejects(() => fetchManifest(baseUrl), /none was sent/);
      await assert.rejects(
        () => fetchManifest(baseUrl, undefined, "wrong"),
        /refused the bootstrap credential/,
      );
    } finally {
      await closeServer(server);
    }
  });

  void it("keeps its own query string out of error messages", async () => {
    for (const status of [401, 500]) {
      const { server, baseUrl } = await startBackend(status);
      try {
        await assert.rejects(
          () => fetchManifest(baseUrl, "http://localhost:3001"),
          (err: Error) => {
            assert.ok(err instanceof CliError);
            assert.ok(problemText(err).includes(`${baseUrl}/dms/frontend`));
            assert.doesNotMatch(problemText(err), /\?|renderer=|clientUrl/);
            return true;
          },
        );
      } finally {
        await closeServer(server);
      }
    }
  });

  void it("names the URL and the refused connection instead of 'fetch failed'", async () => {
    const backendUrl = await closedBackendUrl();
    await assert.rejects(
      () => fetchManifest(backendUrl),
      (err: Error) => {
        assert.ok(err instanceof BackendUnreachableError);
        assert.equal(err.code, "ECONNREFUSED");
        assert.equal(
          err.message,
          `Cannot reach the DMS backend at ${backendUrl}`,
        );
        const text = problemText(err);
        assert.match(text, /Connection refused \(ECONNREFUSED\)/);
        assert.match(text, /→ Start the backend/);
        assert.doesNotMatch(text, /fetch failed/);
        return true;
      },
    );
  });

  void it("names an unknown host", async () => {
    await assert.rejects(
      () => fetchManifest("http://dms-backend.invalid:5010"),
      (err: Error) => {
        assert.ok(err instanceof BackendUnreachableError);
        assert.match(err.code ?? "", /^(ENOTFOUND|EAI_AGAIN)$/);
        assert.equal(
          err.message,
          "Cannot reach the DMS backend at http://dms-backend.invalid:5010",
        );
        assert.match(problemText(err), /'dms-backend\.invalid'/);
        return true;
      },
    );
  });
}

void describe("fetchManifest", () => {
  registerQueryAndVersionTests();

  registerVersionMessageAndRendererTests();

  registerCredentialAndNetworkTests();

  void it("rejects a backend URL fetch cannot use, before any request", async () => {
    for (const backendUrl of ["localhost:5010", "http://dms backend:5010"]) {
      await assert.rejects(
        () => fetchManifest(backendUrl),
        (err: Error) => {
          assert.ok(!(err instanceof BackendUnreachableError));
          assert.ok(err instanceof CliError);
          assert.equal(err.exitCode, 1);
          assert.match(
            problemText(err),
            new RegExp(`^✖ Invalid backend URL '${backendUrl}'\n  → `),
          );
          return true;
        },
        backendUrl,
      );
    }
  });

  void it("names an unreachable backend without the credentials of its URL", async () => {
    await assert.rejects(
      () => fetchManifest("http://u:hunter2@127.0.0.1:9"),
      (err: Error) => {
        assert.ok(err instanceof BackendUnreachableError);
        assert.match(problemText(err), /backend at http:\/\/127\.0\.0\.1:9\n/);
        assert.doesNotMatch(problemText(err), /hunter2/);
        return true;
      },
    );
  });

  void it("keeps a backend outage a plain error, so the cache can absorb it", async () => {
    const { server, baseUrl } = await startBackend(500);
    try {
      await assert.rejects(
        () => fetchManifest(baseUrl),
        (err: Error) => !(err instanceof ManifestUnauthorizedError),
      );
    } finally {
      await closeServer(server);
    }
  });
});

void describe("resolveManifest with a cached manifest", () => {
  async function withCachedWorkspace(
    run: (workspace: string) => Promise<void>,
  ): Promise<void> {
    const workspace = mkdtempSync(join(tmpdir(), "dms-manifest-cache-"));
    const { server, baseUrl } = await startBackend();
    try {
      await resolveManifest(workspace, baseUrl, "fallback");
      await run(workspace);
    } finally {
      await closeServer(server);
      rmSync(workspace, { recursive: true, force: true });
    }
  }

  async function resolveAgainst(
    workspace: string,
    status = 200,
    cacheUse: ManifestCacheUse = "fallback",
  ): Promise<ReturnType<typeof resolveManifest>> {
    const { server, baseUrl } = await startBackend(status);
    try {
      return await resolveManifest(workspace, baseUrl, cacheUse);
    } finally {
      await closeServer(server);
    }
  }

  void it("refuses an unsupported protocol version instead of replaying the cache", async () => {
    await withCachedWorkspace(async (workspace) => {
      const previousVersion = frontendManifest.version;
      frontendManifest.version = 1;
      try {
        await assert.rejects(
          () => resolveAgainst(workspace),
          (err: Error) =>
            err instanceof ManifestRefusedError &&
            /serves frontend manifest version 1/.test(err.message),
        );
      } finally {
        frontendManifest.version = previousVersion;
      }
    });
  });

  void it("refuses a mismatched renderer instead of replaying the cache", async () => {
    await withCachedWorkspace(async (workspace) => {
      const previousModules = frontendManifest.modules;
      frontendManifest.modules = [
        {
          name: "wrong",
          priority: 0,
          renderer: { name: "react", version: "19" },
        },
      ];
      try {
        await assert.rejects(
          () => resolveAgainst(workspace),
          ManifestRefusedError,
        );
      } finally {
        frontendManifest.modules = previousModules;
      }
    });
  });

  void it("replays the cache when the backend cannot be reached", async () => {
    await withCachedWorkspace(async (workspace) => {
      const resolved = await resolveManifest(
        workspace,
        await closedBackendUrl(),
        "fallback",
      );
      assert.equal(resolved.fromCache, true);
      assert.deepEqual(resolved.manifest, manifest);
    });
  });

  void it("still replays the cache when the backend fails", async () => {
    await withCachedWorkspace(async (workspace) => {
      const resolved = await resolveAgainst(workspace, 503);
      assert.equal(resolved.fromCache, true);
      assert.deepEqual(resolved.manifest, manifest);
    });
  });

  void it("replays the cache offline without asking the backend", async () => {
    await withCachedWorkspace(async (workspace) => {
      const { server, baseUrl, requests } = await startBackend();
      try {
        const resolved = await resolveManifest(workspace, baseUrl, "offline");
        assert.equal(resolved.fromCache, true);
        assert.equal(requests.length, 0);
      } finally {
        await closeServer(server);
      }
    });
  });

  void it("leaves the failure as it is when there is no cache to replay", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "dms-manifest-cache-"));
    try {
      await assert.rejects(
        async () =>
          resolveManifest(workspace, await closedBackendUrl(), "fallback"),
        BackendUnreachableError,
      );
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});
