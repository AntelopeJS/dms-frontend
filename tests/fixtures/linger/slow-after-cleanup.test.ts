import * as assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { after, it } from "node:test";
import { PAST_LIMIT_MS } from "./limits.ts";

after(async () => {
  await sleep(PAST_LIMIT_MS);
});

void it("cleans up for longer than the linger limit", () => {
  assert.equal(1 + 1, 2);
});
