import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { dynamicImports } from "../scripts/source-checks/dynamic-imports";

void describe("Windows paths handed to import()", () => {
  void it("tells an import() call from the same text in a string", () => {
    const code = [
      "await import(rendererPath);",
      "import(url.href);",
      'import("vite");',
      "// import(commented)",
      "const line = `declare type Row = import(${source}).Row;`;",
    ].join("\n");
    assert.deepEqual(
      dynamicImports(code).map(({ argument, byUrl }) => [argument, byUrl]),
      [
        ["rendererPath", false],
        ["url.href", true],
        ['"vite"', true],
      ],
    );
  });
});
