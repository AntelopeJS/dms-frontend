/**
 * The catalogs the application loads: every module's messages, which weigh
 * hundreds of kilobytes once all the modules of an application are merged,
 * against the few dozen messages a page shows.
 *
 * @packageDocumentation
 */
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import {
  createFrontendModuleRegistry,
  materializeLayers,
  type ResolvedLayer,
  writeFrontendModuleRegistry,
  writeLocaleMessages,
} from "../src/common";
import { clientOutput } from "../templates/vue/client-chunking.mjs";
import { temporaryDirectory } from "./fixtures/temporary-directory.mts";
import { readText } from "./helpers/files";
import { isFlag, isObjectLike, isText } from "./helpers/guards";
import { isJsonObject, isJsonValue, jsonAt, readJson } from "./helpers/json";
import { present } from "./helpers/present";

interface ManifestChunk {
  file: string;
  isEntry?: boolean;
  isDynamicEntry?: boolean;
  imports?: string[];
}

type LocaleMessages = { [key: string]: string | LocaleMessages };

function isLocaleMessages(value: unknown): value is LocaleMessages {
  return (
    isObjectLike(value) &&
    !Array.isArray(value) &&
    Object.values(value).every(
      (message) => isText(message) || isLocaleMessages(message),
    )
  );
}

function isOptionalFlag(value: unknown): value is boolean | undefined {
  return value === undefined || isFlag(value);
}

function isManifestChunk(value: unknown): value is ManifestChunk {
  if (!isJsonValue(value)) return false;
  const imports = jsonAt(value, "imports");
  return (
    isText(jsonAt(value, "file")) &&
    isOptionalFlag(jsonAt(value, "isEntry")) &&
    isOptionalFlag(jsonAt(value, "isDynamicEntry")) &&
    (imports === undefined || (Array.isArray(imports) && imports.every(isText)))
  );
}

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

/** Markers only one catalog carries, to find where each one ends up. */
const ENGLISH = {
  greeting: "Hello",
  only_english: "english-only-marker",
  error: { network: { title: "Offline" } },
};
const FRENCH = { greeting: "Bonjour-french-marker" };

function writeCatalogFixture(workspace: string, layer: ResolvedLayer): void {
  write(
    join(layer.path, "package.json"),
    JSON.stringify({ name: layer.packageName }),
  );
  write(
    join(layer.path, "i18n", "locales", "app-en-GB.json"),
    JSON.stringify(ENGLISH),
  );
  write(
    join(layer.path, "i18n", "locales", "app-fr-FR.json"),
    JSON.stringify(FRENCH),
  );
  mkdirSync(workspace);
  materializeLayers(workspace, [layer]);
  writeFrontendModuleRegistry(workspace, [layer]);
  writeLocaleMessages(
    workspace,
    createFrontendModuleRegistry(workspace, [layer]),
  );
}

void describe("the locale catalogs of a module with layers", () => {
  void it("takes a message two layers define from the one whose name sorts last", () => {
    const root = temporaryDirectory("dms-locale-layers-");
    const shared = join(root, "workspace");
    const layered: ResolvedLayer = {
      path: join(root, "layered"),
      packageName: "@fixture/layered",
    };
    write(
      join(layered.path, "package.json"),
      JSON.stringify({ name: layered.packageName }),
    );
    for (const name of ["a", "b"])
      write(
        join(layered.path, "layers", name, "i18n/locales/ui-en-GB.json"),
        JSON.stringify({ title: `from ${name}` }),
      );
    mkdirSync(shared);
    materializeLayers(shared, [layered]);
    writeFrontendModuleRegistry(shared, [layered]);
    assert.deepEqual(
      JSON.parse(readText(join(shared, "locales.generated", "en.json"))),
      { title: "from b" },
    );
  });
});

void describe("generated locale catalogs", () => {
  const root = realpathSync.native(
    mkdtempSync(join(tmpdir(), "dms-locale-files-")),
  );
  const workspace = join(root, "workspace");
  const layer: ResolvedLayer = {
    path: join(root, "source"),
    packageName: "@fixture/app",
  };

  before(() => {
    writeCatalogFixture(workspace, layer);
  });

  after(() => rmSync(root, { recursive: true, force: true }));

  async function generatedMessages(locale: string): Promise<LocaleMessages> {
    const loaded: unknown = await import(
      pathToFileURL(join(workspace, "locales.generated", `${locale}.ts`)).href
    );
    assert.ok(isObjectLike(loaded) && "default" in loaded);
    assert.ok(isLocaleMessages(loaded.default), `${locale} holds messages`);
    return loaded.default;
  }

  void it("completes each locale's catalog with the English messages it lacks", async () => {
    const french = await generatedMessages("fr");
    assert.deepEqual(french, {
      greeting: FRENCH.greeting,
      only_english: ENGLISH.only_english,
    });
    assert.deepEqual(
      JSON.parse(readText(join(workspace, "locales.generated", "fr.json"))),
      FRENCH,
    );
  });

  void it("keeps the renderer's own French over a module's English-only wording", async () => {
    const french = await generatedMessages("fr");
    const { createI18n } = await import("vue-i18n");
    const { showNetworkErrors } =
      await import("../templates/vue/network-error.ts");
    const i18n = createI18n({
      legacy: false,
      locale: "fr",
      fallbackLocale: "en",
      messages: { fr: french },
    });
    const document = new EventTarget();
    Reflect.set(globalThis, "window", globalThis);
    Reflect.set(globalThis, "document", document);
    const titles: string[] = [];
    const removeListener = showNetworkErrors(
      (toast) => titles.push(toast.title),
      i18n.global,
    );
    try {
      document.dispatchEvent(
        new CustomEvent("inertia:networkError", { cancelable: true }),
      );
    } finally {
      removeListener();
      Reflect.deleteProperty(globalThis, "window");
      Reflect.deleteProperty(globalThis, "document");
    }
    assert.deepEqual(titles, ["Connexion perdue"]);
  });

  void it("keeps every catalog out of the client entry, one file per locale", async () => {
    write(
      join(workspace, "main.ts"),
      'import { loadLocaleMessages } from "./locales.generated";\n' +
        "void loadLocaleMessages(navigator.language).then(console.log);\n",
    );
    const outDir = join(workspace, "dist");
    const { build } = await import("vite");
    await build({
      root: workspace,
      configFile: false,
      logLevel: "silent",
      build: {
        outDir,
        emptyOutDir: true,
        manifest: true,
        minify: false,
        rolldownOptions: {
          input: join(workspace, "main.ts"),
          output: clientOutput,
        },
      },
    });
    const built = readJson(join(outDir, ".vite", "manifest.json"));
    assert.ok(isJsonObject(built), "the build wrote a manifest");
    const manifest = new Map<string, ManifestChunk>();
    for (const [key, chunk] of Object.entries(built)) {
      assert.ok(isManifestChunk(chunk), `${key} is a manifest chunk`);
      manifest.set(key, chunk);
    }
    const entry = [...manifest.values()].find((chunk) => chunk.isEntry);
    assert.ok(entry, "the build has an entry");
    const loadedFirst = [
      entry,
      ...(entry.imports ?? []).map((key) => present(manifest.get(key), key)),
    ]
      .map((chunk) => readText(join(outDir, chunk.file)))
      .join("\n");
    assert.doesNotMatch(loadedFirst, /english-only-marker/);
    assert.doesNotMatch(loadedFirst, /Bonjour-french-marker/);
    for (const locale of ["en", "fr"]) {
      const chunk = manifest.get(`locales.generated/${locale}.ts`);
      assert.ok(chunk?.isDynamicEntry, `${locale} is a file of its own`);
    }
  });
});
