import { defu } from "defu";
import { clonePlain, clonePlainRecord, isPlainRecord } from "./ui-app-config";

/**
 * The DMS app config the layers' `app/app.config.ts` make: the layer configs, highest precedence first, merged into a new object that
 * shares nothing with them: the modules extend what this returns, and must not
 * write into a config module's exports, which a development server keeps from
 * one setup of the modules to the next.
 */
export function mergeLayerAppConfigs(
  configs: readonly unknown[],
): ReturnType<typeof clonePlainRecord> {
  return defu({}, ...configs.filter(isPlainRecord).map(clonePlainRecord));
}

function isSameValue<Value>(left: Value, right: Value): boolean {
  if (Array.isArray(left) && Array.isArray(right))
    return (
      left.length === right.length &&
      left.every((item, index) => isSameValue(item, right[index]))
    );
  if (isPlainRecord(left) && isPlainRecord(right)) {
    const keys = Object.keys(left);
    return (
      keys.length === Object.keys(right).length &&
      keys.every(
        (key) =>
          Object.hasOwn(right, key) && isSameValue(left[key], right[key]),
      )
    );
  }
  return Object.is(left, right);
}

/**
 * What `after` holds that `before` does not: each value added or changed, down
 * through the records both hold. An array counts as one value.
 */
export function appConfigChanges<Config extends Record<string, unknown>>(
  before: Config,
  after: Config,
): Partial<Config> {
  const changes: Partial<Config> = {};
  for (const [key, value] of Object.entries(after)) {
    const previous = before[key];
    if (isPlainRecord(previous) && isPlainRecord(value)) {
      const nested = appConfigChanges(previous, value);
      if (Object.keys(nested).length > 0) Reflect.set(changes, key, nested);
    } else if (!isSameValue(previous, value)) {
      Reflect.set(changes, key, clonePlain(value));
    }
  }
  return changes;
}

/**
 * `config` with `changes` on top: a record both hold is merged, anything else
 * the changes hold replaces what `config` has, arrays included.
 */
export function withAppConfigChanges<Config extends Record<string, unknown>>(
  config: Config,
  changes: Partial<Config>,
): Config {
  const result = { ...config };
  for (const [key, value] of Object.entries(changes)) {
    const current = result[key];
    Reflect.set(
      result,
      key,
      isPlainRecord(current) && isPlainRecord(value)
        ? withAppConfigChanges(current, value)
        : clonePlain(value),
    );
  }
  return result;
}

/**
 * Make `target` hold what `source` holds, in place: a record both hold is
 * updated rather than replaced, so whoever kept it, a component reading
 * `useDmsAppConfig().branding` for instance, sees the new values too, and a
 * key `source` no longer has is removed.
 */
export function assignInPlace<Config extends Record<string, unknown>>(
  target: Config,
  source: Config,
): void {
  for (const key of Object.keys(target)) {
    if (!Object.hasOwn(source, key)) Reflect.deleteProperty(target, key);
  }
  for (const [key, value] of Object.entries(source)) {
    const current = target[key];
    if (isPlainRecord(current) && isPlainRecord(value))
      assignInPlace(current, value);
    else Reflect.set(target, key, value);
  }
}
