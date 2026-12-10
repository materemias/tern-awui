import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { htmlImage } from "./html-image";

/** Attribute text with every character HTML escapes, amid plain ones. */
const value = fc.string({ unit: fc.constantFrom("a", "Z", "1", ".", " ", "&", "<", ">", '"', "'", "=", "/", ";", ":", "\n"), maxLength: 10 });
/** A width or height as written, and what the picture keeps of it: a length, never anything else. */
const size = fc.oneof(
  fc.tuple(fc.stringMatching(/^\d{1,4}(\.\d{1,2})?(px|%|vw|vh|ch|em)?$/), fc.constantFrom("", " ")).map(([v, pad]) => ({ written: `${pad}${v}${pad}`, kept: v as string | undefined })),
  fc.constantFrom("auto", "10pt", "1;background:url(x)", "-5", "", "50 %", "1e3", "calc(1px)", "1px;").map((v) => ({ written: v, kept: undefined as string | undefined })),
);
/** How a value is quoted: double, single, bare when it can be, or no `=` at all when empty. */
const quoting = fc.record({ style: fc.constantFrom("double", "single", "bare", "none"), angles: fc.boolean(), apos: fc.constantFrom("&#39;", "&apos;"), before: fc.constantFrom("", " ", "\n"), after: fc.constantFrom("", " ", "\t") });
const gap = fc.constantFrom(" ", "  ", "\n", "\t", " \n\t");

/** ` name="value"` as HTML may write it; decoding it gives back `v`. */
function attribute(name: string, v: string, q: typeof quoting extends fc.Arbitrary<infer Q> ? Q : never, space: string): string {
  if (q.style === "none" && v === "") return `${space}${name}`;
  const amp = v.replaceAll("&", "&amp;");
  const angled = q.angles ? amp.replaceAll("<", "&lt;").replaceAll(">", "&gt;") : amp;
  const quoted =
    q.style === "single" ? `'${angled.replaceAll("'", q.apos)}'` : q.style === "bare" && /^[^\s"'=<>`]+$/.test(angled) ? angled : `"${angled.replaceAll('"', "&quot;")}"`;
  return `${space}${name}${q.before}=${q.after}${quoted}`;
}

/** A lone `<img>` with src and any of alt, title, width and height, in any order and case, and the picture it is. */
const picture = fc
  .record({
    others: fc.shuffledSubarray(["alt", "title", "width", "height"] as const),
    at: fc.nat(),
    src: value.filter((v) => v !== ""),
    alt: value,
    title: value,
    width: size,
    height: size,
    quotes: fc.array(quoting, { minLength: 5, maxLength: 5 }),
    gaps: fc.array(gap, { minLength: 5, maxLength: 5 }),
    cased: fc.array(fc.boolean(), { minLength: 6, maxLength: 6 }),
    open: fc.mixedCase(fc.constant("img")),
    close: fc.constantFrom(">", "/>", " >", " />", "\n>"),
    around: fc.constantFrom("", " ", "\n"),
  })
  .map((p) => {
    const names: ("src" | (typeof p.others)[number])[] = [...p.others];
    names.splice(p.at % (names.length + 1), 0, "src");
    const written = { src: p.src, alt: p.alt, title: p.title, width: p.width.written, height: p.height.written };
    const attrs = names.map((name, i) => attribute(p.cased[i] ? name.toUpperCase() : name, written[name], p.quotes[i], p.gaps[i]));
    // A bare value runs on into a `/` right after it, as in HTML: the tag closes after a space then.
    const close = (attrs: string[]) => (p.close === "/>" && /=[^"']*[^"']$/.test(attrs.at(-1) ?? "") ? " />" : p.close);
    const expected = {
      src: p.src,
      alt: names.includes("alt") ? p.alt : "",
      title: names.includes("title") ? p.title : undefined,
      ...(names.includes("width") && p.width.kept ? { width: p.width.kept } : {}),
      ...(names.includes("height") && p.height.kept ? { height: p.height.kept } : {}),
    };
    return { attrs, html: (attrs: string[]) => `${p.around}<${p.open}${attrs.join("")}${close(attrs)}${p.around}`, expected };
  });

describe("htmlImage", () => {
  // f80d9f4: a lone <img> of src, alt, title, width and height is a picture: its values decoded as written, a size kept only when it is a length.
  test("a plain <img> reads back the values it was written with", () => {
    fc.assert(
      fc.property(picture, (p) => {
        expect(htmlImage(p.html(p.attrs))).toEqual(p.expected);
      }),
    );
  });

  // f80d9f4: any other attribute, a repeated one, a missing src, another tag or more markup leaves the HTML as text.
  test("anything more than a plain <img> is no picture", () => {
    const spoil = fc.oneof(
      fc
        .tuple(fc.mixedCase(fc.constantFrom("onerror", "onload", "style", "class", "srcset", "id", "data-x", "loading", "usemap")), fc.nat())
        .map(([name, at]) => (attrs: string[]) => attrs.toSpliced(at % (attrs.length + 1), 0, ` ${name}="x"`)),
      fc.nat().map((at) => (attrs: string[]) => attrs.toSpliced(at % (attrs.length + 1), 0, attrs[at % attrs.length].toUpperCase())),
      fc.constant((attrs: string[]) => attrs.filter((a) => !/^\s+src\b/i.test(a))),
      fc.constantFrom("<b>x</b>", "text", "<img src=y>").map((more) => (attrs: string[]) => [...attrs.slice(0, -1), `${attrs.at(-1)}>${more}<x`]),
    );
    fc.assert(
      fc.property(picture, spoil, fc.constantFrom("img", "image", "imgx", "picture"), (p, change, tag) => {
        const html = p.html(change(p.attrs));
        expect(htmlImage(tag === "img" ? html : html.replace(/<img/i, `<${tag}`))).toBeNull();
      }),
    );
  });
});
