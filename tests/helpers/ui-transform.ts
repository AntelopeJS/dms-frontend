interface TransformPlugin {
  transform: (
    this: { error(message: string): never },
    code: string,
    id: string,
  ) => { code: string; map: null } | null;
}

/** Builds a transform harness for a Nuxt UI Vite plugin whose predicate matches `@nuxt/ui`. */
export function nuxtUiTransform(
  factory: (match: (file: string) => boolean) => TransformPlugin,
  defaultId: string,
) {
  return (code: string, id = defaultId) => {
    const plugin = factory((file: string) =>
      file.includes("/node_modules/@nuxt/ui/"),
    );
    const context = {
      error(message: string): never {
        throw new Error(message);
      },
    };
    return plugin.transform.call(context, code, id);
  };
}
