/**
 * The document for a page: `template` with each of its markers filled by the
 * render.
 *
 * Each marker is found in the pristine `template`, at the one position the
 * template holds it, so a value a marker is filled with never becomes a marker
 * in turn. The parts are joined, so a `$&`, `$'` or `` $` `` in a value is
 * text, not a replacement pattern. A marker the template does not hold is left
 * out, as replacing an absent string would leave the template unchanged. For an ordinary page, whose render fills no
 * marker with another and no value with a `$` pattern, the result is the
 * template with each marker replaced once, exactly as a chain of `replace`
 * calls produced it.
 *
 * @param {string} template The page template, before any value is inserted
 * @param {readonly { marker: string, with: string }[]} fills The markers to
 *   fill and the value for each
 * @returns {string}
 */
export function fillTemplate(template, fills) {
  const found = fills
    .map(({ marker, with: value }) => ({
      at: template.indexOf(marker),
      length: marker.length,
      value,
    }))
    .filter(({ at }) => at !== -1)
    .sort((left, right) => left.at - right.at);
  let result = "";
  let cursor = 0;
  for (const { at, length, value } of found) {
    if (at < cursor) continue;
    result += template.slice(cursor, at) + value;
    cursor = at + length;
  }
  return result + template.slice(cursor);
}
