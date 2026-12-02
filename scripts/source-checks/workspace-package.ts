import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { BUILD_STEPS } from "../../src/commands/build-action";
import {
  expectMatch,
  isJsonObject,
  isStringList,
  type Problem,
  ROOT,
  type SourceCheck,
  TEMPLATE_DIR,
  templateText,
} from "./repository";

interface WorkspaceManifest {
  scripts: Record<string, string>;
  dependencies: Record<string, string>;
}

function isStringMap(value: unknown): value is Record<string, string> {
  return isJsonObject(value) && isStringList(Object.values(value));
}

function isWorkspaceManifest(value: unknown): value is WorkspaceManifest {
  return (
    isJsonObject(value) &&
    "scripts" in value &&
    isStringMap(value.scripts) &&
    "dependencies" in value &&
    isStringMap(value.dependencies)
  );
}

function workspaceManifest(): WorkspaceManifest {
  const manifest: unknown = JSON.parse(templateText("package.json"));
  if (!isWorkspaceManifest(manifest))
    throw new Error(
      "templates/vue/package.json holds no scripts or dependencies",
    );
  return manifest;
}

function hasVersion(value: unknown): value is { version: string } {
  return (
    isJsonObject(value) &&
    "version" in value &&
    typeof value.version === "string"
  );
}

const DECLARED_PATCH = /^\s+"[^"]+":\s*(patches\/\S+)$/gm;
const PINNED_PATCH = /^\s+"(@?[^@"]+)@([^"]+)":\s*patches\/\S+$/gm;

/** Every patch file the workspace declares. */
function declaredPatches(): string[] {
  return [...templateText("pnpm-workspace.yaml").matchAll(DECLARED_PATCH)].map(
    ([, patch]) => patch ?? [],
  );
}

/** The `[name, version]` of every dependency the workspace patches. */
function patchedDependencies(): [string, string][] {
  return [
    ...templateText("pnpm-workspace.yaml").matchAll(PINNED_PATCH),
  ].flatMap(([, name, version]) =>
    name === undefined || version === undefined ? [] : [[name, version]],
  );
}

function everyShippedPatchIsDeclared(): Problem[] {
  const shipped = readdirSync(join(TEMPLATE_DIR, "patches"))
    .map((name) => `patches/${name}`)
    .sort();
  const declared = declaredPatches().sort();
  if (shipped.length === 0) return ["templates/vue/patches ships no patch"];
  return JSON.stringify(declared) === JSON.stringify(shipped)
    ? []
    : [
        `templates/vue/pnpm-workspace.yaml declares ${JSON.stringify(declared)}, templates/vue/patches ships ${JSON.stringify(shipped)}`,
      ];
}

/** A range would let a fresh install resolve a newer release, which pnpm refuses when the patch loses its target. */
function everyPatchedDependencyIsPinned(): Problem[] {
  const patched = patchedDependencies();
  if (patched.length === 0)
    return ["templates/vue/pnpm-workspace.yaml declares no patch"];
  const { dependencies } = workspaceManifest();
  return patched.flatMap(([name, version]) =>
    dependencies[name] === version
      ? []
      : [
          `templates/vue/package.json has ${name} at ${dependencies[name]}, its patch targets ${version}`,
        ],
  );
}

function installedVersion(name: string): string {
  const installed: unknown = JSON.parse(
    readFileSync(join(ROOT, "node_modules", name, "package.json"), "utf8"),
  );
  if (!hasVersion(installed))
    throw new Error(`The installed ${name} has no version`);
  return installed.version;
}

/** `pnpm eslint-globals` lists the composables of the installed @nuxt/ui, installed as `nuxt-ui-auto-imports` so that no test fixture resolves it, and it must be the one the workspace runs. */
function nuxtUiMatchesTheWorkspace(): Problem[] {
  const installed = installedVersion("nuxt-ui-auto-imports");
  const pinned = workspaceManifest().dependencies["@nuxt/ui"];
  return pinned === installed
    ? []
    : [
        `templates/vue/package.json pins @nuxt/ui ${pinned}, the installed version is ${installed}`,
      ];
}

function vueuseMatchesTheInstalledPatchTarget(): Problem[] {
  const installed = installedVersion("@vueuse/core");
  const pinned = workspaceManifest().dependencies["@vueuse/core"];
  return [
    ...(pinned === installed
      ? []
      : [
          `templates/vue/package.json pins @vueuse/core ${pinned}, the installed version is ${installed}`,
        ]),
    ...expectMatch(
      templateText("pnpm-workspace.yaml"),
      new RegExp(
        `"@vueuse/core@${installed}": patches/@vueuse__core@${installed}\\.patch`,
      ),
      `templates/vue/pnpm-workspace.yaml does not patch @vueuse/core@${installed}`,
    ),
  ];
}

function buildScriptRunsTheBuildSteps(): Problem[] {
  const { scripts } = workspaceManifest();
  const byName = new Map(Object.entries(scripts));
  const chained = BUILD_STEPS.map((step) => byName.get(step.script)).join(
    " && ",
  );
  return chained === scripts["build"]
    ? []
    : [
        `templates/vue/package.json build is ${JSON.stringify(scripts["build"])}, the CLI runs ${JSON.stringify(chained)}`,
      ];
}

export const WORKSPACE_PACKAGE_CHECKS: SourceCheck[] = [
  {
    name: "every shipped renderer patch is declared",
    run: everyShippedPatchIsDeclared,
  },
  {
    name: "every patched dependency is pinned to its patch target",
    run: everyPatchedDependencyIsPinned,
  },
  {
    name: "the @vueuse/core patch targets the installed version",
    run: vueuseMatchesTheInstalledPatchTarget,
  },
  {
    name: "the installed @nuxt/ui is the workspace's",
    run: nuxtUiMatchesTheWorkspace,
  },
  {
    name: "the workspace build script runs the CLI's build steps in order",
    run: buildScriptRunsTheBuildSteps,
  },
];
