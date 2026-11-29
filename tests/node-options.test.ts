import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { serverNodeOptions, workspaceNodeOptions } from "../src/node-options";

void describe("the NODE_OPTIONS of a dev server or a build", () => {
  void it("keeps the caller's options, so a --require preload reaches the server", () => {
    assert.equal(
      serverNodeOptions("--require /srv/clock.js"),
      "--max-old-space-size=4096 --require /srv/clock.js",
    );
  });

  void it("puts the caller's heap size last, so it wins over the default", () => {
    assert.equal(
      serverNodeOptions("--max-old-space-size=8192"),
      "--max-old-space-size=4096 --max-old-space-size=8192",
    );
  });

  void it("gives the default heap alone when the caller sets none", () => {
    assert.equal(serverNodeOptions(undefined), "--max-old-space-size=4096");
    assert.equal(serverNodeOptions("  "), "--max-old-space-size=4096");
  });
});

void describe("the NODE_OPTIONS of a source runner's workspace tools", () => {
  void it("keeps the caller's heap size, so vue-tsc gets the heap the caller asked for", () => {
    assert.equal(
      workspaceNodeOptions("--max-old-space-size=10240"),
      "--max-old-space-size=10240",
    );
    assert.equal(
      workspaceNodeOptions("--max_old_space_size=8192"),
      "--max_old_space_size=8192",
    );
  });

  void it("drops the caller's preloads and loaders, which the workspace tools must not run", () => {
    assert.equal(
      workspaceNodeOptions(
        "--require /srv/clock.js --max-old-space-size=8192 --import tsx",
      ),
      "--max-old-space-size=8192",
    );
  });

  void it("keeps every heap size option in order, so the one Node applies last still wins", () => {
    assert.equal(
      workspaceNodeOptions(
        "--max-old-space-size=4096  --max-heap-size=10240 --max-old-space-size-percentage=50",
      ),
      "--max-old-space-size=4096 --max-heap-size=10240 --max-old-space-size-percentage=50",
    );
  });

  void it("gives none when the caller sets no heap size", () => {
    assert.equal(workspaceNodeOptions(undefined), undefined);
    assert.equal(workspaceNodeOptions("--require /srv/clock.js"), undefined);
  });
});
