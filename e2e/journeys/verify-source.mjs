import { journeys as include } from "../verify-source-include.mjs";
import { journeys as kill } from "../verify-source-kill.mjs";
import { journeys as layouts } from "../verify-source-layouts.mjs";
import { journeys as run } from "../verify-source-run.mjs";
import { byRunner } from "../standalone.mjs";

export const { journeys, runJourneys } = byRunner([...run, ...include, ...layouts, ...kill]);
