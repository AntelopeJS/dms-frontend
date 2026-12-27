import { appendFileSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const scenario = process.env.FAKE_PNPM_SCENARIO ?? "success";
const env = {
  updateNotifier: process.env.npm_config_update_notifier,
  viteLogLevel: process.env.DMS_VITE_LOG_LEVEL,
  nodeEnv: process.env.NODE_ENV,
};
const log = process.env.FAKE_PNPM_LOG;
if (!log) throw new Error("FAKE_PNPM_LOG is not set");
appendFileSync(log, `${JSON.stringify({ args, env })}\n`);

/** The first materialized layer, as Vite and pnpm name it. */
const layerCopy = join(
  process.cwd(),
  "frontend-modules",
  readdirSync(join(process.cwd(), "frontend-modules"))[0],
);

function install() {
  console.log("Scope: all 2 workspace projects");
  console.error(
    "(node:4242) [DEP0169] DeprecationWarning: `url.parse()` behavior is not standardized",
  );
  console.log("Progress: resolved 3, reused 3, downloaded 0, added 0");
  if (scenario === "install-fails") {
    for (let line = 1; line <= 20; line += 1)
      console.log(`install output line ${line}`);
    console.log(`${layerCopy}:`);
    console.error(
      " ERR_PNPM_FETCH_404  GET https://registry.npmjs.org/nope: Not Found - 404",
    );
    process.exit(1);
  }
  const heldBack = ["tldts-core", "@scope/late"].find(
    (name) => !args.includes(`--config.minimum-release-age-exclude=${name}`),
  );
  if (scenario === "immature-only" && heldBack) {
    console.error(
      ` ERR_PNPM_NO_MATURE_MATCHING_VERSION  Version 7.6.2 (released 23 hours ago) of ${heldBack} does not meet the minimumReleaseAge constraint`,
    );
    console.error(`\nThe latest release of ${heldBack} is "7.6.2".`);
    process.exit(1);
  }
  const vueTsc = join(process.cwd(), "node_modules/vue-tsc/bin");
  mkdirSync(vueTsc, { recursive: true });
  writeFileSync(join(vueTsc, "vue-tsc.js"), "");
  console.log("Packages: +3");
  console.log("Progress: resolved 3, reused 3, downloaded 0, added 3, done");
}

/** @param {string | undefined} script The package script the fake runs, the argument after `run` */
function build(script) {
  if (script === "build:types")
    writeFileSync(join(process.cwd(), "auto-imports.d.ts"), "export {};\n");
  if (script === "build:client") {
    console.error("");
    console.error(
      "(!) Some chunks are larger than 500 kB after minification. Consider:",
    );
    console.error("- Using dynamic import() to code-split the application");
    if (scenario === "many-warnings")
      for (let line = 1; line <= 10000; line += 1)
        console.error(
          `[plugin builtin:vite-transform] Failed to load tsconfig 'frontend-modules/fx/.types/tsconfig.json': Tsconfig not found (${line})`,
        );
  }
  if (script === "build:ssr" && scenario === "ssr-fails") {
    const file = join(layerCopy, "app/components/Callout.vue");
    console.error("error during build:");
    console.error("[vite:vue] [vue/compiler-sfc] Unexpected token (10:50)");
    console.error("");
    console.error(file);
    console.error("10 |  const props = withDefaults(defineProps<Props>(), {{{");
    console.error("   |                                                    ^");
    console.error(`file: ${file}:10:50`);
    console.error(
      "    at constructor (/ws/node_modules/@babel/parser/lib/index.js:1:1)",
    );
    process.exit(1);
  }
}

if (args[0] === "install") install();
else build(args[args.indexOf("run") + 1]);
