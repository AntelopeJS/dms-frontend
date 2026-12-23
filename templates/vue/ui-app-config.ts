import { defu } from "defu";
import type { DeepPartial } from "./frontend-runtime/module-registration";

interface MergeState {
  pristine: ReturnType<typeof clonePlainRecord>;
  mergedFrom: object | null;
}

interface MergeOptions {
  /**
   * The DMS config was merged before and has changed since, in place: its
   * identity alone cannot tell.
   */
  isChanged?: boolean;
}

/** Whether `value` is a config object, whose values are the config's own to give. */
export function isPlainRecord(
  value: unknown,
): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

/** A deep copy of the records and arrays in `record`, sharing anything else. */
export function clonePlainRecord<Config extends Record<string, unknown>>(
  record: Config,
): Config {
  const copy = { ...record };
  for (const [key, entry] of Object.entries(record))
    Reflect.set(copy, key, clonePlain(entry));
  return copy;
}

/** A deep copy of the records and arrays in `value`, sharing anything else. */
export function clonePlain<Value>(value: Value): Value | object {
  const held: unknown = value;
  if (Array.isArray(held)) {
    const items: unknown[] = held;
    return items.map((item) => clonePlain(item));
  }
  return isPlainRecord(held) ? clonePlainRecord(held) : value;
}

/**
 * Merges the DMS app config into Nuxt UI's, which lives for the whole process.
 * Each DMS config is merged once, so arrays that defu concatenates never pile
 * up across renders. A new DMS config, after a development reload, replaces
 * the previous merge: Nuxt UI's object is reset to its own values first, so
 * changed and removed keys both reach the next server render. So does a DMS
 * config a layer's edited app config changed in place, in the browser, once
 * the caller says so.
 */
export function createUiAppConfigMerger() {
  const states = new WeakMap<object, MergeState>();
  return <Config extends Record<string, unknown>>(
    uiAppConfig: Config,
    dmsAppConfig: DeepPartial<Config>,
    { isChanged = false }: MergeOptions = {},
  ): void => {
    let state = states.get(uiAppConfig);
    if (state === undefined) {
      state = {
        pristine: clonePlainRecord({ ...uiAppConfig }),
        mergedFrom: null,
      };
      states.set(uiAppConfig, state);
    }
    if (state.mergedFrom === dmsAppConfig && !isChanged) return;
    const merged = defu(
      clonePlainRecord(dmsAppConfig),
      clonePlainRecord(state.pristine),
    );
    for (const key of Object.keys(uiAppConfig)) {
      if (!Object.hasOwn(merged, key)) Reflect.deleteProperty(uiAppConfig, key);
    }
    Object.assign(uiAppConfig, merged);
    state.mergedFrom = dmsAppConfig;
  };
}
