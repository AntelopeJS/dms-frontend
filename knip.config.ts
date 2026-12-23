import { antelopeKnipConfig } from "@antelopejs/tooling-configs/knip";

/** The test files the suite runs from tests/, which knip's defaults do not cover. */
const TEST_SUITE_ENTRIES = ["tests/**/*.test.ts"];

/** Every file of the suite under tests/, helpers and fixtures included. */
const TEST_SUITE_FILES = ["tests/**/*.ts"];

/** The `.mts` scripts, which the preset's project leaves out. */
const ESM_SCRIPT_FILES = ["scripts/**/*.mts"];

/** The formal checks that the tests run, with the files they import. */
const FORMAL_CHECK_ENTRIES = [".agents/skills/formal-*/check.mjs"];
const FORMAL_CHECK_FILES = [".agents/skills/formal-*/*.mjs"];

/**
 * Templates are compiled inside the consumer's project, against its
 * dependency graph (vite, the Vue plugins, the generated modules). Analysing
 * them here would only report a graph this package does not own.
 */
const CONSUMER_COMPILED_TEMPLATES = ["templates/**"];

/** Imported by the shipped templates, resolved in the consumer's project. */
const SHIPPED_TEMPLATE_DEPENDENCIES = [
  "@unhead/vue",
  "@vitejs/plugin-vue",
  "@vue/server-renderer",
  "defu",
  "ofetch",
  "unplugin-auto-import",
  "vue-i18n",
];

/** Run by path from a test workspace that links this package's `node_modules`, as the shipped workspace runs it. */
const LINKED_TEST_DEPENDENCIES = ["vue-tsc"];

/** Declared to choose the version that installs for a peer of `@antelopejs/dms-eslint-plugin`. */
const PEER_VERSION_DEPENDENCIES = ["eslint"];

export default antelopeKnipConfig({
  entry: [...TEST_SUITE_ENTRIES, ...FORMAL_CHECK_ENTRIES],
  project: [...TEST_SUITE_FILES, ...ESM_SCRIPT_FILES, ...FORMAL_CHECK_FILES],
  ignore: CONSUMER_COMPILED_TEMPLATES,
  ignoreDependencies: [
    ...SHIPPED_TEMPLATE_DEPENDENCIES,
    ...LINKED_TEST_DEPENDENCIES,
    ...PEER_VERSION_DEPENDENCIES,
  ],
});
