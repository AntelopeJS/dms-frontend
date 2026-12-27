import * as assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { it } from "node:test";
import { templateModule } from "./helpers/template-copy";

type EmailTemplate = Pick<
  typeof import("../templates/vue/server/email.mjs"),
  "renderEmailTemplate" | "watchEmailBundle"
>;

function writeTemplate(moduleRoot: string, text: string): void {
  writeFileSync(
    join(moduleRoot, "emails", "Welcome.vue"),
    `<template><p>${text}</p></template>\n`,
  );
}

/**
 * A copy of the template inside the repository, so the builder resolves Vite
 * and Vue from it, with one module whose `emails/` holds `templates`.
 */
async function emailWorkspace(templates: Record<string, string>): Promise<{
  workspace: string;
  moduleRoot: string;
  email: EmailTemplate;
}> {
  const workspace = mkdtempSync(resolve(".email-bundle-watch-"));
  const moduleRoot = join(workspace, "frontend-modules", "fixture");
  cpSync("templates/vue", workspace, { recursive: true });
  writeFileSync(join(workspace, "package.json"), '{"type":"module"}');
  writeFileSync(join(workspace, "frontend-paths.generated.json"), "{}");
  writeFileSync(
    join(workspace, "generated-frontend-modules.json"),
    JSON.stringify({
      modules: [{ id: "fixture", root: moduleRoot, options: {} }],
    }),
  );
  writeFileSync(join(workspace, "email-locales.generated.json"), '["en"]');
  writeFileSync(
    join(workspace, "app-configs.generated.ts"),
    "export const appConfigs = [];\n",
  );
  writeFileSync(
    join(workspace, "frontend-builds.generated.ts"),
    "export const frontendBuilds = [];\n",
  );
  mkdirSync(join(workspace, "locales.generated"));
  writeFileSync(join(workspace, "locales.generated", "en.json"), "{}");
  mkdirSync(join(moduleRoot, "emails"), { recursive: true });
  writeFileSync(
    join(moduleRoot, "dms.email.ts"),
    `export const serverEmailTemplates = { "./emails/Welcome.vue": () => import("./emails/Welcome.vue") };\n`,
  );
  for (const [name, source] of Object.entries(templates)) {
    writeFileSync(join(moduleRoot, "emails", name), source);
  }
  const email = await templateModule(workspace, "server/email.mjs");
  return { workspace, moduleRoot, email };
}

/** Stops the watcher and waits for its exit, so it holds no file of the workspace. */
async function stopBuilder(builder: ChildProcess | undefined): Promise<void> {
  if (!builder || builder.exitCode !== null || builder.signalCode !== null)
    return;
  const exited = once(builder, "exit");
  builder.kill();
  await exited;
}

void it("builds the email bundle at the first render in development and rebuilds it when a template changes", async () => {
  const previousDev = process.env.DMS_DEV;
  const { workspace, moduleRoot, email } = await emailWorkspace({
    "Welcome.vue": "<template><p>Welcome, first edition</p></template>\n",
  });
  let builder: ChildProcess | undefined;
  try {
    const render = () => email.renderEmailTemplate("Welcome", {});

    process.env.DMS_DEV = "true";
    assert.match(await render(), /Welcome, first edition/);
    builder = email.watchEmailBundle();

    writeTemplate(moduleRoot, "Welcome, second edition");
    const deadline = Date.now() + 60_000;
    let second = await render();
    while (!second.includes("second edition") && Date.now() < deadline) {
      await new Promise((settle) => setTimeout(settle, 200));
      second = await render();
    }
    assert.match(second, /Welcome, second edition/);
  } finally {
    if (previousDev === undefined) delete process.env.DMS_DEV;
    else process.env.DMS_DEV = previousDev;
    await stopBuilder(builder);
    rmSync(workspace, { recursive: true, force: true });
  }
});

/** Renders with `render` until `done` accepts the outcome, an error included. */
async function renderUntil(
  render: () => Promise<string>,
  done: (outcome: string) => boolean,
): Promise<string> {
  const deadline = Date.now() + 60_000;
  let outcome: string;
  do {
    await new Promise((settle) => setTimeout(settle, 200));
    outcome = await render().catch(String);
  } while (!done(outcome) && Date.now() < deadline);
  return outcome;
}

/** Runs `check` on a development server's e-mails, and stops their builder. */
async function inDevelopment(
  check: (fixture: Awaited<ReturnType<typeof emailWorkspace>>) => Promise<void>,
): Promise<void> {
  const previousDev = process.env.DMS_DEV;
  const fixture = await emailWorkspace({
    "Welcome.vue": "<template><p>first</p></template>\n",
  });
  process.env.DMS_DEV = "true";
  try {
    await check(fixture);
  } finally {
    await stopBuilder(fixture.email.watchEmailBundle());
    if (previousDev === undefined) delete process.env.DMS_DEV;
    else process.env.DMS_DEV = previousDev;
    rmSync(fixture.workspace, { recursive: true, force: true });
  }
}

void it("starts another builder after one that was killed", async () => {
  await inDevelopment(async ({ email, moduleRoot }) => {
    const render = () => email.renderEmailTemplate("Welcome", {});
    assert.match(await render(), /first/);
    await stopBuilder(email.watchEmailBundle());
    writeTemplate(moduleRoot, "second");
    assert.match(
      await renderUntil(render, (html) => html.includes("second")),
      /second/,
    );
  });
});

void it("renders a template added beside the others, without a restart", async () => {
  await inDevelopment(async ({ email, moduleRoot }) => {
    writeFileSync(
      join(moduleRoot, "dms.email.ts"),
      'export const serverEmailTemplates = import.meta.glob("./emails/**/*.vue");\n',
    );
    assert.match(await email.renderEmailTemplate("Welcome", {}), /first/);
    writeFileSync(
      join(moduleRoot, "emails", "Added.vue"),
      "<template><p>added</p></template>\n",
    );
    assert.match(
      await renderUntil(
        () => email.renderEmailTemplate("Added", {}),
        (html) => html.includes("<p>added"),
      ),
      /<p>added/,
    );
  });
});

void it("renders with an edited build declaration, without a restart", async () => {
  await inDevelopment(async ({ email, moduleRoot, workspace }) => {
    const declare = (brand: string) =>
      writeFileSync(
        join(moduleRoot, "dms.frontend.build.ts"),
        `export default (build: any) => build.registerVitePlugins(() => [{ name: "brand", enforce: "pre", transform: (code: string, id: string) => id.endsWith("Welcome.vue") ? code.replace("first", "${brand}") : null }]);\n`,
      );
    declare("brand one");
    writeFileSync(
      join(workspace, "frontend-builds.generated.ts"),
      'import setup from "./frontend-modules/fixture/dms.frontend.build.ts";\nexport const frontendBuilds = [{ id: "fixture", setup }];\n',
    );
    const render = () => email.renderEmailTemplate("Welcome", {});
    assert.match(await render(), /brand one/);
    declare("brand two");
    assert.match(
      await renderUntil(render, (html) => html.includes("brand two")),
      /brand two/,
    );
  });
});

void it("lets a render in progress finish before a rebuild replaces the bundle", async () => {
  const { workspace, moduleRoot, email } = await emailWorkspace({
    "Welcome.vue": `<script setup lang="ts">
const props = defineProps<{ footer?: boolean }>();
let Footer: unknown;
if (props.footer) {
  await (globalThis as { emailRenderGate?: Promise<void> }).emailRenderGate;
  Footer = (await import("./Footer.vue")).default;
}
</script>
<template><p>Welcome</p><component :is="Footer" v-if="Footer" /></template>
`,
    "Footer.vue": "<template><p>Footer, first edition</p></template>\n",
  });
  let builder: ChildProcess | undefined;
  let openGate = () => {};
  try {
    builder = email.watchEmailBundle();
    assert.match(await email.renderEmailTemplate("Welcome", {}), /Welcome/);

    Reflect.set(
      globalThis,
      "emailRenderGate",
      new Promise<void>((open) => {
        openGate = open;
      }),
    );
    const held = email.renderEmailTemplate("Welcome", { footer: true });
    const rebuild = once(builder, "message");
    writeFileSync(
      join(moduleRoot, "emails", "Footer.vue"),
      "<template><p>Footer, second edition</p></template>\n",
    );
    assert.deepEqual((await rebuild)[0], { state: "building" });
    const order: string[] = [];
    const ready = once(builder, "message").then((args: unknown[]) => {
      order.push("ready");
      return args[0];
    });
    const queued = email.renderEmailTemplate("Welcome", {}).then((html) => {
      order.push("queued");
      return html;
    });
    openGate();
    const firstHtml = await held;
    order.push("held");
    assert.match(firstHtml, /Footer, first edition/);
    assert.deepEqual(await ready, { state: "ready" });
    assert.deepEqual(
      order.filter((event) => event !== "queued"),
      ["held", "ready"],
      "the rebuild waited for the render",
    );
    assert.equal(
      order.indexOf("queued") !== 0,
      true,
      "new renders wait for the build",
    );
    assert.match(await queued, /Welcome/);
    assert.match(
      await email.renderEmailTemplate("Welcome", { footer: true }),
      /Footer, second edition/,
    );
  } finally {
    openGate();
    Reflect.deleteProperty(globalThis, "emailRenderGate");
    await stopBuilder(builder);
    rmSync(workspace, { recursive: true, force: true });
  }
});
