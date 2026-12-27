import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { it } from "node:test";
import { judgeJourney } from "./helpers/journey-checks";

void it("reports the failed checks of a journey that throws after them", async () => {
  const problems = await judgeJourney({
    id: "throws-after-a-failed-check",
    run: async (ctx) => {
      await ctx.verify("a step", [ctx.equal("the check", 2, 1)]);
      throw new Error("boom");
    },
  });

  const evidence = problems.at(-1)?.replace("evidence in ", "") ?? "";
  rmSync(evidence, { recursive: true, force: true });
  assert.deepEqual(problems, [
    "the check: expected 1, got 2",
    "it threw Error: boom",
    `evidence in ${evidence}`,
  ]);
});
