import * as assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { after, it } from "node:test";
import { PAST_LIMIT_MS } from "./limits.ts";

const AFTER_MS = 500;

after(async () => {
  await sleep(AFTER_MS);
});

void it("runs before the top-level await", () => {
  assert.equal(1 + 1, 2);
});

await sleep(100);

void it("runs after the top-level await", async () => {
  await sleep(AFTER_MS + PAST_LIMIT_MS);
  assert.equal(2 + 2, 4);
});
