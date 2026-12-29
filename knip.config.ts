import { antelopeKnipConfig } from "@antelopejs/tooling-configs/knip";

/** The test files the suite runs from tests/, which knip's defaults do not cover. */
const TEST_SUITE_ENTRIES = ["tests/**/*.test.ts"];

/** Every file of the suite under tests/, helpers and fixtures included. */
const TEST_SUITE_FILES = ["tests/**/*.ts"];

/** The formal checks that the tests run, with the files they import. */
const FORMAL_CHECK_ENTRIES = [".agents/skills/formal-*/check.mjs"];
const FORMAL_CHECK_FILES = [
  ".agents/skills/formal-*/*.mjs",
  ".agents/formal/*.mjs",
];

/**
 * Templates are compiled inside the consumer's project, against its
 * dependency graph (vite, the Vue plugins, the generated modules). Analysing
 * them here would only report a graph this package does not own.
 */
const CONSUMER_COMPILED_TEMPLATES = ["templates/**"];

/** Run by path from a test workspace that links this package's `node_modules`, as the shipped workspace runs it. */
const LINKED_TEST_DEPENDENCIES = ["vue-tsc"];

/** Declared to choose the version that installs for a peer of `@antelopejs/dms-eslint-plugin`. */
const PEER_VERSION_DEPENDENCIES = ["eslint"];

export default antelopeKnipConfig({
  entry: [...TEST_SUITE_ENTRIES, ...FORMAL_CHECK_ENTRIES],
  project: [...TEST_SUITE_FILES, ...FORMAL_CHECK_FILES],
  ignore: CONSUMER_COMPILED_TEMPLATES,
  ignoreDependencies: [
    ...LINKED_TEST_DEPENDENCIES,
    ...PEER_VERSION_DEPENDENCIES,
  ],
});
