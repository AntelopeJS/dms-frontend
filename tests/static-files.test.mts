import assert from "node:assert/strict";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readlink,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { addressOf } from "./helpers/net";
import { present } from "./helpers/present";

const FONT = Buffer.from("wOF2 font bytes");
const SCRIPT = "export const probe = 1;\n".repeat(64);
const SCRIPT_BROTLI = Buffer.from("brotli bytes");
const SCRIPT_GZIP = Buffer.from("gzip bytes");
const ONE_DAY_MS = 86_400_000;
/** More than the sockets between the two ends hold. */
const LARGE_BYTES = 32 * 1024 * 1024;
const OPEN_FILES = "/proc/self/fd";
const SETTLE_MS = 2000;

function registerEncodingTests(base: () => string): void {
  void it("tags each encoding of a built asset apart", async () => {
    const brotli = await fetch(`${base()}/assets/app-abc123.js`, {
      headers: { "accept-encoding": "br" },
    });
    assert.equal(brotli.headers.get("content-encoding"), "br");
    assert.equal(
      brotli.headers.get("cache-control"),
      "public, max-age=31536000, immutable",
    );
    assert.equal(brotli.headers.get("content-type"), "text/javascript");
    await brotli.body?.cancel();
    const identity = await fetch(`${base()}/assets/app-abc123.js`, {
      headers: { "accept-encoding": "identity" },
    });
    assert.equal(identity.headers.get("content-encoding"), null);
    assert.equal(await identity.text(), SCRIPT);
    assert.notEqual(brotli.headers.get("etag"), identity.headers.get("etag"));

    const crossed = await fetch(`${base()}/assets/app-abc123.js`, {
      headers: {
        "accept-encoding": "identity",
        "if-none-match": present(brotli.headers.get("etag"), "the brotli etag"),
      },
    });
    assert.equal(crossed.status, 200);
    await crossed.body?.cancel();
  });

  void it("sends the precompressed copy the client wants most, never one it refused with q=0", async () => {
    const answers = [
      ["app-abc123.js", "br;q=0, gzip", "gzip"],
      ["app-abc123.js", "gzip;q=0", null],
      ["app-abc123.js", "br;q=0.5, gzip", "gzip"],
      ["app-abc123.js", "*;q=0, gzip", "gzip"],
      ["app-abc123.js", "br, gzip, identity;q=0", "br"],
      ["app-abc123.js", "identity, br;q=0.5, gzip;q=0.5", null],
      ["style-def456.css", "br, gzip;q=0.5", "gzip"],
    ] as const;
    for (const [path, accepted, encoding] of answers) {
      const response = await fetch(`${base()}/assets/${path}`, {
        method: "HEAD",
        headers: { "accept-encoding": accepted },
      });
      assert.equal(
        response.headers.get("content-encoding"),
        encoding,
        `${path} with Accept-Encoding: ${accepted}`,
      );
    }
  });
}

function registerReadTests(
  site: () => { root: string; base: string },
  failures: unknown[],
): void {
  void it(
    "closes the file of a download the client gave up",
    {
      skip: process.platform !== "linux",
    },
    async () => {
      const { root, base } = site();
      const file = join(root, "assets", "video-abc123.webm");
      await writeFile(file, Buffer.alloc(LARGE_BYTES));
      const openCopies = async () => {
        const links = (await readdir(OPEN_FILES)).map((descriptor) =>
          readlink(join(OPEN_FILES, descriptor)).catch(() => ""),
        );
        return (await Promise.all(links)).filter((path) => path === file)
          .length;
      };
      for (let count = 0; count < 5; count += 1) {
        const answer = await fetch(`${base}/assets/video-abc123.webm`);
        await answer.body?.cancel();
      }
      const deadline = Date.now() + SETTLE_MS;
      while ((await openCopies()) > 0 && Date.now() < deadline) await delay(20);
      assert.equal(await openCopies(), 0);
    },
  );

  void it(
    "fails one request, not the server, on a file it cannot read",
    {
      skip: process.platform === "win32" || process.geteuid?.() === 0,
    },
    async () => {
      const { root, base } = site();
      const file = join(root, "assets", "locked-abc123.js");
      await writeFile(file, SCRIPT);
      await chmod(file, 0);
      failures.length = 0;
      await assert.rejects(async () => {
        await (await fetch(`${base}/assets/locked-abc123.js`)).text();
      });
      assert.match(String(failures[0]), /EACCES/);
    },
  );
}

void describe("the files of the build", () => {
  let root = "";
  let server: Server | undefined;
  let base = "";
  const failures: unknown[] = [];

  before(async () => {
    const { serveStaticFile } =
      await import("../templates/vue/server/static-files.mjs");
    const { publicBuildFile } =
      await import("../templates/vue/server/built-files.mjs");
    root = await mkdtemp(join(tmpdir(), "dms-static-files-"));
    await mkdir(join(root, "fonts"));
    await mkdir(join(root, "assets"));
    await writeFile(join(root, "fonts", "Face.woff2"), FONT);
    await writeFile(join(root, "assets", "app-abc123.js"), SCRIPT);
    await writeFile(join(root, "assets", "app-abc123.js.br"), SCRIPT_BROTLI);
    await writeFile(join(root, "assets", "app-abc123.js.gz"), SCRIPT_GZIP);
    await writeFile(join(root, "assets", "style-def456.css"), SCRIPT);
    await writeFile(join(root, "assets", "style-def456.css.gz"), SCRIPT_GZIP);
    await writeFile(join(root, "index.html"), "<!doctype html>");
    await mkdir(join(root, ".vite"));
    await writeFile(join(root, ".vite", "manifest.json"), "{}");
    const site = createServer((request, response) => {
      const pathname = new URL(request.url ?? "/", "http://frontend").pathname;
      const file = publicBuildFile(root, pathname);
      if (file) {
        serveStaticFile(file, request, response, {
          immutable: pathname.startsWith("/assets/"),
        }).catch((error: unknown) => {
          failures.push(error);
          response.destroy();
        });
        return;
      }
      response.writeHead(404);
      response.end();
    });
    server = site;
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
    const address = addressOf(site);
    base = `http://127.0.0.1:${address.port}`;
  });

  after(async () => {
    server?.close();
    await rm(root, { recursive: true, force: true });
  });

  void it("sends a font with its type, revalidated rather than downloaded again", async () => {
    const first = await fetch(`${base}/fonts/Face.woff2`);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("content-type"), "font/woff2");
    assert.equal(first.headers.get("cache-control"), "no-cache");
    assert.deepEqual(Buffer.from(await first.arrayBuffer()), FONT);
    const tag = first.headers.get("etag");
    const modified = first.headers.get("last-modified");
    assert.match(tag ?? "", /^W\/"[0-9a-f]+-[0-9a-f]+"$/);
    assert.ok(tag);
    assert.ok(modified);

    const byTag = await fetch(`${base}/fonts/Face.woff2`, {
      headers: { "if-none-match": tag },
    });
    assert.equal(byTag.status, 304);
    assert.equal(byTag.headers.get("etag"), tag);
    assert.equal(await byTag.text(), "");

    const byDate = await fetch(`${base}/fonts/Face.woff2`, {
      headers: { "if-modified-since": modified },
    });
    assert.equal(byDate.status, 304);
    await byDate.body?.cancel();
  });

  void it("sends the file again once it changed", async () => {
    const before = await fetch(`${base}/fonts/Face.woff2`);
    const tag = present(before.headers.get("etag"), "the etag");
    await before.body?.cancel();
    const later = new Date(Date.now() + ONE_DAY_MS);
    await utimes(join(root, "fonts", "Face.woff2"), later, later);

    const changed = await fetch(`${base}/fonts/Face.woff2`, {
      headers: { "if-none-match": tag },
    });
    assert.equal(changed.status, 200);
    assert.notEqual(changed.headers.get("etag"), tag);
    assert.deepEqual(Buffer.from(await changed.arrayBuffer()), FONT);
  });

  registerEncodingTests(() => base);

  registerReadTests(() => ({ root, base }), failures);

  void it("lets only the dashboard frame a built file, its HTML template included", async () => {
    for (const path of ["/index.html", "/%69ndex.html", "/fonts/Face.woff2"]) {
      const response = await fetch(`${base}${path}`);
      assert.equal(response.status, 200, path);
      assert.equal(
        response.headers.get("content-security-policy"),
        "frame-ancestors 'self'",
        path,
      );
      await response.body?.cancel();
    }
  });

  void it("answers a HEAD request without a body", async () => {
    const head = await fetch(`${base}/fonts/Face.woff2`, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-length"), String(FONT.length));
    assert.equal(await head.text(), "");
  });

  void it("still serves only the files publicBuildFile names", async () => {
    const metadata = await fetch(`${base}/.vite/manifest.json`);
    assert.equal(metadata.status, 404);
    await metadata.body?.cancel();
  });
});
