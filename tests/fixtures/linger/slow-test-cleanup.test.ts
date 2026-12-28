import * as assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, it } from "node:test";
import { PAST_LIMIT_MS } from "./limits.ts";

afterEach(async () => {
  await sleep(PAST_LIMIT_MS);
});

void it("cleans up in t.after for longer than the linger limit", (t) => {
  t.after(async () => {
    await sleep(PAST_LIMIT_MS);
  });
  assert.equal(1 + 1, 2);
});
