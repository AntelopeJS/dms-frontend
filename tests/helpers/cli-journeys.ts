import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { cliFeatures, judgeJourney } from "./journey-checks.ts";

/** The feature whose journeys take as long as every other CLI journey: a test file and a CI job of its own run them. */
const PREPARE_TYPES = "prepare-types";
const JOURNEY_TIMEOUT_MS = 600_000;

/** Registers the CLI journeys of `prepare-types`, or those of every other feature, as tests. */
export async function registerCliJourneys(
  part: "prepare-types" | "others",
): Promise<void> {
  const features = (await cliFeatures()).filter(
    ({ feature }) => (feature === PREPARE_TYPES) === (part === "prepare-types"),
  );
  assert.ok(features.length > 0, `no CLI journey of ${part}`);
  for (const { feature, journeys } of features) {
    void describe(
      `${feature} journeys`,
      { concurrency: part === "prepare-types" },
      () => {
        for (const journey of journeys) {
          void it(journey.id, { timeout: JOURNEY_TIMEOUT_MS }, async () => {
            assert.deepEqual(await judgeJourney(journey), []);
          });
        }
      },
    );
  }
}
