/**
 * The `<script type="application/json">` the server wrote under `id`, or
 * `null` when it wrote none.
 *
 * The read is scoped to such a script, not to any element with the `id`. The
 * sanitiser that cleans page content drops every `<script>`, and `id` is one
 * of the renderer's own constants, never a value.
 *
 * @param {string} id
 */
export function serverRenderedScript(id: string): HTMLScriptElement | null {
  if (typeof document === "undefined") return null;
  return document.querySelector<HTMLScriptElement>(
    `script[type="application/json"][id="${id}"]`,
  );
}
