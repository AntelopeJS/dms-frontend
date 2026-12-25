/**
 * `path` without the slashes at its start and at its end, trimmed in time
 * linear in its length.
 *
 * @param {string} path
 */
export function trimSlashes(path) {
  let start = 0;
  let end = path.length;
  while (start < end && path[start] === "/") start += 1;
  while (end > start && path[end - 1] === "/") end -= 1;
  return path.slice(start, end);
}
