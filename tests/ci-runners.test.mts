import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { runInNewContext } from "node:vm";

const REPOSITORY = "AntelopeJS/dms-frontend";
const PRIVATE_RUNNER = "self-hosted";

interface WorkflowEvent {
  pull_request?: { head: { repo: { full_name: string } } };
}

/** The runners the jobs of `ci.yml` pick while `RUNNER_CI` names a private one. */
async function runnersFor(event_name: string, event: WorkflowEvent) {
  const workflow = await readFile(
    new URL("../.github/workflows/ci.yml", import.meta.url),
    "utf8",
  );
  const context = {
    github: {
      event_name,
      event: { repository: { visibility: "public" }, ...event },
      repository: REPOSITORY,
    },
    vars: { RUNNER_CI: PRIVATE_RUNNER },
  };
  const runners = [...workflow.matchAll(/^\s+runs-on: (.+)$/gm)].map(
    ([, label = ""]) => {
      const expression = /^\$\{\{(.+)\}\}$/.exec(label)?.[1];
      return expression ? String(runInNewContext(expression, context)) : label;
    },
  );
  assert.ok(runners.length > 0, "ci.yml has jobs that name a runner");
  return [...new Set(runners)];
}

const pullRequestFrom = (full_name: string): WorkflowEvent => ({
  pull_request: { head: { repo: { full_name } } },
});

void describe("the runners of ci.yml", () => {
  void it("are GitHub's own for a fork's pull request, whatever RUNNER_CI names", async () => {
    assert.deepEqual(
      await runnersFor("pull_request", pullRequestFrom("someone/dms-frontend")),
      ["ubuntu-latest"],
    );
  });

  void it("are the ones RUNNER_CI names for the repository's own branches", async () => {
    assert.deepEqual(
      await runnersFor("pull_request", pullRequestFrom(REPOSITORY)),
      [PRIVATE_RUNNER],
    );
    assert.deepEqual(await runnersFor("push", {}), [PRIVATE_RUNNER]);
  });
});
