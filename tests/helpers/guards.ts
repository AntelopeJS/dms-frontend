export {
  isCallable,
  isFlag,
  isNumber,
  isObjectLike,
  isText,
} from "../../src/internal/guards";
export { isTextList } from "../../src/internal/text-list";

/** Whether `value` is a function, whose signature no run-time check can read. */
export function isFunction(value: unknown): value is Function {
  return typeof value === "function";
}
