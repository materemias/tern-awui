import { afterAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import fc from "fast-check";
import { specDom } from "./fakes";

GlobalRegistrator.register({ url: "http://localhost/" });
const restoreDom = specDom();
afterAll(async () => {
  restoreDom();
  await GlobalRegistrator.unregister();
});
// Dynamic on purpose: DOMPurify binds to the window present when it loads (without one it
// returns input unsanitized), and static imports would load it before the DOM above exists.
const { renderMarkdown } = await import("./markdown");

const LOCAL = ["../shot.png", "docs/a b.png", "/home/me/pic.png", "local://plot.png"];
const BLOB = (n: number) => `/api/blob/${String(n).repeat(64)}?type=image%2Fpng`;
/** Alt text with the characters HTML escapes. */
const alt = fc.string({ unit: fc.constantFrom("a", "B", " ", "&", "<", ">", '"', "'", "*", "_"), maxLength: 8 });
const size = fc.oneof(
  fc.stringMatching(/^\d{1,3}(px|%|vw|em)?$/).map((v) => ({ written: v, style: v as string | null })),
  fc.constantFrom("auto", "1;background:url(x)", "10pt").map((v) => ({ written: v, style: null as string | null })),
);
/** A plain `<img>` as an agent writes it, the images the server resolved, and where the picture sits in the text. */
const scene = fc.record({
  src: fc.constantFrom(...LOCAL, "https://example.test/x.png"),
  served: fc.subarray(LOCAL),
  alt,
  width: fc.option(size),
  height: fc.option(size),
  quote: fc.constantFrom('"', "'"),
  place: fc.constantFrom("block", "inline", "list"),
});
type Scene = typeof scene extends fc.Arbitrary<infer S> ? S : never;

function markdown(s: Scene, extra = ""): string {
  const q = s.quote;
  const esc = (v: string) => v.replaceAll("&", "&amp;").replaceAll(q, q === '"' ? "&quot;" : "&#39;");
  const sizes = (["width", "height"] as const).map((side) => (s[side] ? ` ${side}=${q}${esc(s[side].written)}${q}` : "")).join("");
  const tag = `<img src=${q}${s.src}${q} alt=${q}${esc(s.alt)}${q}${sizes}${extra}>`;
  return s.place === "block" ? `Before.\n\n${tag}\n\nAfter.` : s.place === "inline" ? `Look: ${tag} there.` : `- one\n- ${tag} two`;
}

function rendered(md: string, served: string[]): HTMLElement {
  const root = document.createElement("div");
  root.innerHTML = renderMarkdown(md, Object.fromEntries(served.map((href) => [href, BLOB(LOCAL.indexOf(href))])));
  return root;
}

describe("pictures in replies", () => {
  // f80d9f4: a plain <img> in a reply shows as a picture: its resolved local path served, its alt decoded, its lengths kept as a style.
  test("a plain <img> shows as one picture with its served source, its alt and its lengths", () => {
    fc.assert(
      fc.property(scene, (s) => {
        const root = rendered(markdown(s), s.served);
        const imgs = [...root.querySelectorAll("img")];
        expect(imgs).toHaveLength(1);
        // An unresolved local:// name is no URL the page may load: the sanitizer drops it.
        const shown = s.served.includes(s.src) ? BLOB(LOCAL.indexOf(s.src)) : s.src.startsWith("local://") ? null : s.src;
        expect(imgs[0].getAttribute("src")).toBe(shown);
        // The sanitizer trims every attribute value.
        expect(imgs[0].getAttribute("alt")).toBe(s.alt.trim());
        const style = (["width", "height"] as const).flatMap((side) => {
          const v = s[side]?.style;
          return v ? [`${side}:${v}${/\d$/.test(v) ? "px" : ""}`] : [];
        });
        expect(imgs[0].getAttribute("style")).toBe(style.length ? style.join(";") : null);
        expect(root.textContent).not.toContain("<img");
      }),
      { numRuns: 60 },
    );
  });

  // f80d9f4: an <img> carrying anything beyond src, alt, title, width and height stays text.
  test("an <img> with a handler or a style stays text", () => {
    fc.assert(
      fc.property(scene, fc.constantFrom(' onerror="alert(1)"', " onload=x", ' style="position:fixed"', ' class="x"'), (s, extra) => {
        const root = rendered(markdown(s, extra), s.served);
        expect(root.querySelector("img")).toBeNull();
        expect(root.textContent).toContain(`<img src=${s.quote}${s.src}${s.quote}`);
      }),
      { numRuns: 60 },
    );
  });
});
