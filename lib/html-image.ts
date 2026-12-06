// omp tells agents to show a picture as a lone `<img src="…" alt="…">`, `src` a URL or a file path
// (relative to the session's folder), sized by an optional `width`/`height` in px, %, vw, vh, ch or em.

export type HtmlImage = { src: string; alt: string; title?: string; width?: string; height?: string };

const ATTR = /\s+([a-zA-Z-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/y;
const ALLOWED: Record<string, true> = { src: true, alt: true, title: true, width: true, height: true };
/** A bare number is pixels, as in HTML. */
const SIZE = /^\d+(?:\.\d+)?(?:px|%|vw|vh|ch|em)?$/;
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", "#39": "'" };

/**
 * The picture a raw HTML snippet is, when it is exactly one `<img>` with a `src` and no attributes
 * beyond src, alt, title, width and height; anything else (handlers, styles, other tags) is null.
 */
export function htmlImage(html: string): HtmlImage | null {
  const text = html.trim();
  const open = /^<img\b/i.exec(text);
  if (!open) return null;
  const attrs: Record<string, string> = {};
  let at = open[0].length;
  for (;;) {
    ATTR.lastIndex = at;
    const m = ATTR.exec(text);
    if (!m) break;
    const name = m[1].toLowerCase();
    if (ALLOWED[name] !== true || name in attrs) return null;
    attrs[name] = (m[2] ?? m[3] ?? m[4] ?? "").replace(/&(amp|lt|gt|quot|apos|#39);/g, (_, e: string) => ENTITIES[e]);
    at = ATTR.lastIndex;
  }
  if (!/^\s*\/?>$/.test(text.slice(at)) || !attrs.src) return null;
  const image: HtmlImage = { src: attrs.src, alt: attrs.alt ?? "", title: attrs.title };
  for (const side of ["width", "height"] as const) {
    const v = attrs[side]?.trim();
    if (v && SIZE.test(v)) image[side] = v;
  }
  return image;
}
