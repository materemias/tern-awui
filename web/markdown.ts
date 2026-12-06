import { marked } from "marked";
import DOMPurify from "dompurify";
import { htmlImage } from "../lib/html-image";

// Raw HTML in agent output is shown as text, never parsed, except a plain `<img>` (src, alt, title,
// width, height only), which omp's agents use to show a picture. Transcripts carry text from web
// pages and mail, so the rendered HTML is also sanitized: a `javascript:` link tapped here would
// run with this page's shell-control rights.
const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
const escapeAttr = (s: string) => escapeHtml(s).replace(/"/g, "&quot;");
/** The parse in progress's local image URLs: `marked.parse` is synchronous, so one is enough. */
let parseSources: Record<string, string> | undefined;
marked.use({
  gfm: true,
  breaks: true,
  renderer: {
    html: ({ text, block }) => {
      const img = htmlImage(text);
      if (!img) return escapeHtml(text);
      const src = parseSources && Object.hasOwn(parseSources, img.src) ? parseSources[img.src] : img.src;
      const size = (["width", "height"] as const).flatMap((side) => (img[side] ? [`${side}:${img[side]}${/\d$/.test(img[side]) ? "px" : ""}`] : []));
      const tag = `<img src="${escapeAttr(src)}" alt="${escapeAttr(img.alt)}"${img.title ? ` title="${escapeAttr(img.title)}"` : ""}${size.length ? ` style="${size.join(";")}"` : ""}>`;
      return block ? `<p>${tag}</p>\n` : tag;
    },
    // omp's figures: ```svg drawn inline (the sanitizer drops scripts and handlers), ```mermaid
    // left as its source, which <Markdown> swaps for the diagram once the mermaid chunk loads.
    code: ({ text, lang }) => {
      if (lang === "svg") return `<div class="figure">${text}</div>`;
      if (lang === "mermaid") return `<div class="figure mermaid-src"><pre>${escapeHtml(text)}</pre></div>`;
      // Other fences: a plain code block whose language shows in its corner.
      const name = /^[\w+#.-]{1,16}$/.test(lang ?? "") ? ` data-lang="${lang}"` : "";
      return `<pre${name}><code>${escapeHtml(text)}</code></pre>\n`;
    },
  },
});

/**
 * DOMPurify's default URI check minus the risky schemes: http(s)/mailto links, and values with no
 * scheme at all (relative links, and plain attribute values such as an svg's `x="10"`, which a
 * schemes-only pattern would strip). `javascript:`/`data:` links would run with shell-control rights.
 */
const SAFE_URI = /^(?:(?:https?|mailto):|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$))/i;

// DOMPurify's default instance binds to the window present when the module loads. Bind to the
// current document's own window instead: test files each register their own DOM, and the `window`
// global can lag behind `document`; a purifier bound to another window strips every element.
let purifier = DOMPurify;
let purifierDocument: Document | undefined;
function purify(): typeof DOMPurify {
  if (purifierDocument !== document) {
    purifier = DOMPurify(document.defaultView ?? window);
    purifierDocument = document;
  }
  return purifier;
}

/** Agent and note markdown as safe HTML; `imageSources` maps local image paths, markdown or `<img>`, to served URLs. */
export function renderMarkdown(text: string, imageSources?: Record<string, string>): string {
  parseSources = imageSources;
  try {
    const html = marked.parse(text, {
      async: false,
      walkTokens: imageSources ? (token) => {
        if (token.type === "image" && Object.hasOwn(imageSources, token.href)) token.href = imageSources[token.href];
      } : undefined,
    });
    return purify().sanitize(html, { ALLOWED_URI_REGEXP: SAFE_URI });
  } finally {
    parseSources = undefined;
  }
}

/** Tern's colored capture: <pre> and styled <span>s; scripts and links are stripped. */
export function screenHtml(html: string): string {
  return purify().sanitize(html, { ALLOWED_TAGS: ["pre", "span", "b", "i", "u"], ALLOWED_ATTR: ["style"] });
}

/** What the sanitizer puts before every `id` and `name` of an ask form (see `askFormHtml`). */
export const FORM_NAME_PREFIX = "user-content-";

/**
 * An omp `ask` form as safe HTML: its controls, labels, text, tables, pictures. Its own `<form>`
 * and styles go, and buttons with everything in them, as omp skips them. Field names are free text
 * (`action`, `title`), so instead of dropping names that shadow document or form properties,
 * every `id` and `name` is prefixed, and every attribute that points at an id with it.
 */
export function askFormHtml(html: string): DocumentFragment {
  const clean = purify().sanitize(html, {
    ALLOWED_URI_REGEXP: SAFE_URI,
    FORBID_TAGS: ["form", "style"],
    FORBID_ATTR: ["style", "form", "formaction", "autofocus"],
    SANITIZE_DOM: false,
    SANITIZE_NAMED_PROPS: true,
    RETURN_DOM_FRAGMENT: true,
  });
  // Buttons, and inputs that act like one or pick files: omp skips them, and a reset would wipe the picks.
  const buttonLike = ["submit", "reset", "image", "button", "file"];
  for (const el of clean.querySelectorAll<HTMLInputElement>("button, input")) if (el.tagName === "BUTTON" || buttonLike.includes(el.type)) el.remove();
  for (const attr of ["for", "list", "aria-labelledby", "aria-describedby", "aria-controls"]) {
    for (const el of clean.querySelectorAll(`[${attr}]`)) {
      el.setAttribute(attr, el.getAttribute(attr)!.trim().split(/\s+/).map((id) => FORM_NAME_PREFIX + id).join(" "));
    }
  }
  return clean;
}
