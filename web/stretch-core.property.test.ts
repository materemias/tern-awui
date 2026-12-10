// Property tests for the stretch parser, `omp-stretch/stretch-core` (once web/stretch-core.ts): each
// guards a fix that landed here while the parser was still a copy, so a pin bump that brings one back fails.
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { marked } from "marked";
import {
  isLinkable,
  linkedMarkdown,
  type LinkView,
  parse,
  type Segment,
  streamingView,
  stretches,
  withAnswers,
  writeOpen,
} from "omp-stretch/stretch-core";

const closed: LinkView = { href: (op, i) => `u/${op}/${i}`, isOpen: () => false };
const opened: LinkView = { ...closed, isOpen: () => true };

/** The stretch `key` of `parts` drawn `progress` of the way open, without its « link (which goes before any trailing space). */
const grown = (parts: Segment[], key: string, progress: number) =>
  linkedMarkdown(parts, { ...opened, growing: { key, progress } }).replace(/ \[«\]\(u\/close\/\d+\)(\s*)$/, "$1");

const word = fc.stringMatching(/^[a-z]{2,6}$/);
const words = (min: number, max: number) => fc.array(word, { minLength: min, maxLength: max }).map((ws) => ws.join(" "));
const PROGRESSES = [0, 0.1, 0.25, 0.4, 0.5, 0.6, 0.75, 0.9, 1];

// ---------------------------------------------------------------------------
// Growth: the short form's words stay in place while the long form opens around them.

/** A long form of words and markdown links, and a short form of some of them in order (a link as itself or its label). */
function growable(target: fc.Arbitrary<string>) {
  const link = fc
    .record({ image: fc.boolean(), label: words(2, 3), target })
    .map(({ image, label, target }) => ({ text: `${image ? "!" : ""}[${label}](${target})`, label }));
  const item = fc.oneof(word.map((w) => ({ text: w, label: w, isLink: false })), link.map((l) => ({ ...l, isLink: true })));
  return fc
    .array(item, { minLength: 2, maxLength: 8 })
    .filter((items) => items.some((i) => i.isLink))
    .chain((items) =>
      fc
        .tuple(
          fc.subarray([...items.keys()], { minLength: 1 }),
          fc.array(fc.boolean(), { minLength: items.length, maxLength: items.length }),
        )
        .map(([picked, asLabel]) => ({
          long: items.map((i) => i.text).join(" "),
          short: picked.map((k) => (asLabel[k] ? items[k]!.label : items[k]!.text)).join(" "),
          links: items.filter((i) => i.isLink).map((i) => i.text),
        })),
    );
}

/** Whether every link of `links` is drawn whole or not at all in `drawn`, whose plain words hold no brackets or quotes. */
function linksWhole(drawn: string, links: string[]): boolean {
  let rest = drawn;
  for (const link of [...links].sort((a, b) => b.length - a.length)) rest = rest.replaceAll(link, " ");
  return !/[[\]()"'!]/.test(rest);
}

describe("growth", () => {
  const plainTarget = fc.tuple(word, word).map(([a, b]) => `https://x.io/${a}/${b}`);

  // 1f0e36f: a markdown link grows whole: at no progress is part of one drawn as its markup.
  test("a link with a spaced label is drawn whole or not at all while its stretch grows", () => {
    fc.assert(
      fc.property(growable(plainTarget), fc.double({ min: 0, max: 1, noNaN: true }), ({ long, short, links }, p) => {
        const parts = parse(`{{${short}|${long}}}`);
        for (const progress of [...PROGRESSES, p]) expect(linksWhole(grown(parts, short, progress), links)).toBe(true);
        expect(grown(parts, short, 1)).toBe(long);
      }),
    );
  });

  // a9d8fab: a link whose target holds balanced parentheses, or carries a title, still grows whole.
  test("a link with parentheses in its target or a title is drawn whole or not at all while its stretch grows", () => {
    const parenTarget = fc
      .tuple(word, word, fc.option(word, { nil: undefined }))
      .map(([a, b, c]) => `https://en.wiki/${a}_(${b})${c === undefined ? "" : `_${c}`}`);
    const titled = fc
      .tuple(plainTarget, fc.constantFrom('"', "'", "("), words(1, 3))
      .map(([target, quote, title]) => `${target} ${quote}${title}${quote === "(" ? ")" : quote}`);
    fc.assert(
      fc.property(
        growable(fc.oneof(parenTarget, titled)),
        fc.double({ min: 0, max: 1, noNaN: true }),
        ({ long, short, links }, p) => {
          const parts = parse(`{{${short}|${long}}}`);
          for (const progress of [...PROGRESSES, p]) expect(linksWhole(grown(parts, short, progress), links)).toBe(true);
          expect(grown(parts, short, 1)).toBe(long);
        },
      ),
    );
  });

  const fileName = fc.tuple(word, fc.constantFrom("ts", "md", "json", "rs")).map(([w, ext]) => `${w}.${ext}`);
  const dirs = fc.array(word, { minLength: 1, maxLength: 3 }).map((ds) => ds.join("/"));

  // 1f0e36f: a file name the reader read stays in place as it grows into its path, and nothing is added to the long form.
  test("a short form's file names anchor on the paths that end in them", () => {
    const item = fc.oneof(
      word.map((w) => ({ shown: w, read: w })),
      fc
        .tuple(fileName, dirs, fc.boolean())
        .map(([name, dir, dot]) => ({ shown: `${dot ? "./" : ""}${dir}/${name}`, read: name, isPath: true })),
    );
    const doc = fc
      .array(item, { minLength: 1, maxLength: 6 })
      .chain((items) =>
        fc.subarray(items, { minLength: 1 }).map((picked) => ({ long: items.map((i) => i.shown).join(" "), read: picked.map((i) => i.read) })),
      )
      .filter(({ long, read }) => read.some((r) => r.includes(".")) && long.includes("/"));
    fc.assert(
      fc.property(doc, ({ long, read }) => {
        const short = read.join(" ");
        const parts = parse(`{{${short}|${long}}}`);
        // Every word was found, so opening the stretch shows the long form as written, nothing put in front.
        expect(writeOpen(parts)).toBe(long);
        const drawn = grown(parts, short, 0).split(" ");
        expect(drawn).toHaveLength(read.length);
        drawn.forEach((shown, i) => expect(shown === read[i] || shown.endsWith(`/${read[i]}`)).toBe(true));
      }),
    );
  });

  // 1f0e36f: a URL's last part is not what the reader read, so it never anchors a file name.
  test("a URL ending in a short form's file name is not drawn before the stretch grows", () => {
    const doc = fc
      .record({ before: fc.array(word, { maxLength: 3 }), name: fileName, dir: dirs, after: fc.array(word, { maxLength: 3 }) })
      .chain(({ before, name, dir, after }) =>
        fc.tuple(fc.subarray(before), fc.subarray(after)).map(([b, a]) => ({
          long: [...before, `https://x.io/${dir}/${name}`, ...after].join(" "),
          short: [...b, name, ...a].join(" "),
        })),
      );
    fc.assert(fc.property(doc, ({ long, short }) => expect(grown(parse(`{{${short}|${long}}}`), short, 0)).not.toContain("://")));
  });
});

// ---------------------------------------------------------------------------
// Parsing: what the reader sees closed and what opening shows.

/** Longest common subsequence length of two word lists. */
function common(a: string[], b: string[]): number {
  const row = new Array<number>(b.length + 1).fill(0);
  for (const x of a) {
    let diagonal = 0;
    for (let j = 1; j <= b.length; j++) {
      const above = row[j]!;
      row[j] = x === b[j - 1] ? diagonal + 1 : Math.max(row[j]!, row[j - 1]!);
      diagonal = above;
    }
  }
  return row[b.length]!;
}

describe("parse", () => {
  // 826d5f6: a short form of sentence punctuation or nothing is too small to press: the words of its sentence before it open it.
  test("a wordless short form takes on its sentence's words, which open it and lose nothing", () => {
    const lead = fc
      .tuple(fc.array(fc.tuple(word, fc.constantFrom("", ",")), { maxLength: 3 }), word, fc.constantFrom("", ".", "!"))
      .map(([first, last, end]) => [...first.map(([w, comma]) => w + comma), last + end].join(" "));
    const doc = fc.record({
      prefix: fc.constantFrom("", "- ", "1. ", "> ", "**Fix:** ", "It broke. ", "Earlier, then. "),
      lead,
      sep: fc.constantFrom("", " "),
      punct: fc.constantFrom("", ".", "!", "?", "…", ",", ";", ":", " .", ". "),
      long: fc.tuple(fc.constantFrom(", ", " "), words(1, 4), fc.constantFrom("", ".")).map((p) => p.join("")),
      after: fc.constantFrom("", " Next.", "\nMore here."),
    });
    fc.assert(
      fc.property(doc, ({ prefix, lead, sep, punct, long, after }) => {
        const parts = parse(`${prefix}${lead}${sep}{{${punct}|${long}}}${after}`);
        const short = /[.!?]$/.test(lead) ? lead : `${lead}${punct.trim()}`;
        expect(linkedMarkdown(parts, closed)).toBe(`${prefix}[${short}](u/open/0)${after}`);
        expect(writeOpen(parts)).toBe(`${prefix}${lead}${sep}${long}${after}`);
      }),
    );
  });

  // 826d5f6: opening a stretch never hides what the reader read: its long form keeps at least half the short form's words, in order.
  test("an opened long form carries at least half its short form's words, and is kept as written when it already does", () => {
    const vocab = fc.constantFrom("cache", "build", "fails", "stale", "lock", "key", "run", "bump");
    fc.assert(
      fc.property(fc.array(vocab, { minLength: 1, maxLength: 5 }), fc.array(vocab, { minLength: 1, maxLength: 8 }), (short, long) => {
        const shown = writeOpen(parse(`{{${short.join(" ")}|${long.join(" ")}}}`));
        expect(2 * common(short, shown.split(" "))).toBeGreaterThanOrEqual(short.length);
        if (2 * common(short, long) >= short.length) expect(shown).toBe(long.join(" "));
      }),
    );
  });

  // 826d5f6: a stretch with an empty long form reads exactly as its short form written as plain text, keys included.
  test("an empty long form is the same as its short form written plainly", () => {
    type Item = { short: string; body: string | Item[] };
    const { doc } = fc.letrec<{ doc: Item[]; item: Item }>((tie) => ({
      doc: fc.array(tie("item"), { minLength: 1, maxLength: 4 }),
      item: fc.record({
        short: fc.constantFrom("alpha", "beta", "gamma"),
        body: fc.oneof<fc.Arbitrary<string | Item[]>[]>(
          { maxDepth: 3, depthSize: "small" },
          fc.constantFrom("", " ", "  ", "\t", "\n"),
          tie("doc"),
        ),
      }),
    }));
    // A filler word before every stretch, so no stretch reads as a gist repeated after its copy.
    const write = (items: Item[], plain: boolean): string =>
      items
        .map(({ short, body }) => {
          if (typeof body !== "string") return `and {{${short}|${write(body, plain)}}}`;
          return plain ? `and ${short}` : `and {{${short}|${body}}}`;
        })
        .join(" ");
    fc.assert(
      fc.property(doc, (items) => {
        const withEmpty = parse(write(items, false));
        const plain = parse(write(items, true));
        expect(stretches(withEmpty).map((s) => s.key)).toEqual(stretches(plain).map((s) => s.key));
        expect(writeOpen(withEmpty)).toBe(writeOpen(plain));
        expect(streamingView(withEmpty)).toBe(streamingView(plain));
        expect(linkedMarkdown(withEmpty, closed)).toBe(linkedMarkdown(plain, closed));
      }),
    );
  });

  // 826d5f6: a gist written once before its stretch and once as its short form shows once, snake_case words included.
  test("a gist written before its own stretch shows only as the stretch", () => {
    const snake = fc.array(word, { minLength: 2, maxLength: 3 }).map((ws) => ws.join("_"));
    const gist = fc
      .tuple(fc.array(fc.oneof(word, snake), { minLength: 1, maxLength: 4 }), fc.constantFrom("", "."))
      .map(([ws, end]) => ws.join(" ") + end);
    const doc = fc.record({
      prefix: fc.constantFrom("", "- ", "1. ", "## ", "> ", "Earlier one. "),
      wrap: fc.constantFrom("", "**"),
      gist,
      more: words(1, 3),
    });
    fc.assert(
      fc.property(doc, ({ prefix, wrap, gist, more }) => {
        const parts = parse(`${prefix}${wrap}${gist}${wrap} {{${gist}|${gist} ${more}.}}`);
        expect(linkedMarkdown(parts, closed)).toBe(`${prefix}[${gist}](u/open/0)`);
      }),
    );
  });

  const sentence = fc
    .record({
      quote: fc.constantFrom(["", ""], ["(", ")"], ['"', '"']),
      words: fc.array(word, { minLength: 3, maxLength: 6 }),
      end: fc.constantFrom(".", "!", "?", "…"),
      closerInside: fc.boolean(),
    })
    .map(({ quote: [open, close], words, end, closerInside }) => {
      const body = words.join(" ");
      return closerInside ? `${open}${body}${end}${close}` : `${open}${body}${close}${end}`;
    });

  // eb7d355: a sentence written in `{{…}}` without its `|` is a long form whose short form was left out: it opens from the words before it.
  test("a pipe-less sentence opens from the words before it, or is drawn open with none", () => {
    const withLead = fc.record({
      prefix: fc.constantFrom("", "- ", "2. ", "Earlier one. "),
      lead: fc.tuple(words(1, 3), fc.constantFrom("", ".")).map(([ws, end]) => ws + end),
      sentence,
      after: fc.constantFrom("", " Next.", "\n3. More here."),
    });
    const alone = fc.record({ prefix: fc.constantFrom("", "- ", "2. "), lead: fc.constant(""), sentence, after: fc.constantFrom("", " Next.") });
    fc.assert(
      fc.property(fc.oneof(withLead, alone), ({ prefix, lead, sentence, after }) => {
        const parts = parse(`${prefix}${lead}${lead ? " " : ""}{{${sentence}}}${after}`);
        const shown = lead ? `[${lead}](u/open/0)` : sentence;
        expect(linkedMarkdown(parts, closed)).toBe(`${prefix}${shown}${after}`);
        expect(writeOpen(parts)).toBe(`${prefix}${lead}${lead ? " " : ""}${sentence}${after}`);
      }),
    );
  });

  // eb7d355: `{{name}}`, `{{ user.name }}`, `{{#if done}}`: a pipe-less `{{…}}` that is not a sentence stays literal everywhere.
  test("a pipe-less placeholder that is no sentence is shown as written", () => {
    const placeholder = fc.oneof(
      fc.tuple(fc.constantFrom("", " ", "#if ", "/"), word, fc.option(fc.constantFrom(".", ".name", "_id"), { nil: "" }), fc.constantFrom("", " ")).map(
        (p) => p.join(""),
      ),
      fc.tuple(words(3, 5), fc.constantFrom("", ",", ":")).map(([ws, end]) => `${ws[0]!.toUpperCase()}${ws.slice(1)}${end}`),
    );
    fc.assert(
      fc.property(fc.constantFrom("", "Hello ", "Done. "), placeholder, (before, inner) => {
        const text = `${before}{{${inner}}} end`;
        const parts = parse(text);
        expect(writeOpen(parts)).toBe(text);
        expect(streamingView(parts)).toBe(text);
        expect(linkedMarkdown(parts, closed)).toBe(text);
      }),
    );
  });
});

// ---------------------------------------------------------------------------
// ✦ answers, spliced into the reply as one more stretch at the end of the one they deepen.

describe("✦ answers", () => {
  // 826d5f6: answers to the same stretch go in in the order they came, each once, inside that stretch only.
  test("each answer lands once, inside its own stretch, after the answers before it", () => {
    const doc = fc.record({
      gists: fc.array(fc.constantFrom("alpha", "beta", "gamma"), { minLength: 1, maxLength: 3 }),
      picks: fc.array(fc.nat({ max: 8 }), { minLength: 1, maxLength: 6 }),
    });
    fc.assert(
      fc.property(doc, ({ gists, picks }) => {
        const text = gists.map((g, i) => `w${i} {{${g}|${g} detail}}`).join(" ");
        const keys = stretches(parse(text)).map((s) => s.key);
        const answers = picks.map((n, i) => ({ key: keys[n % keys.length]!, text: `Q${i}Q.` }));
        const parts = parse(withAnswers(text, answers));
        const whole = writeOpen(parts);
        for (const { text } of answers) expect(whole.split(text)).toHaveLength(2);
        for (const key of keys) {
          const inside = writeOpen(stretches(parts).find((s) => s.key === key)!.long!);
          const own = answers.filter((a) => a.key === key).map((a) => inside.indexOf(a.text));
          expect(own.every((at) => at >= 0)).toBe(true);
          expect(own).toEqual([...own].sort((a, b) => a - b));
          for (const other of answers.filter((a) => a.key !== key)) expect(inside).not.toContain(other.text);
        }
      }),
    );
  });

  // 826d5f6: an answer after a long form ending in a table (blockquoted or not) or a fence renders outside that block; after prose it reads on in its paragraph.
  test("an answer never joins a table or code block, and continues a paragraph of prose", () => {
    const cells = fc.array(word, { minLength: 3, maxLength: 3 });
    const table = fc
      .record({
        cols: fc.integer({ min: 1, max: 3 }),
        header: cells,
        rows: fc.array(cells, { minLength: 1, maxLength: 3 }),
        lead: fc.boolean(),
        trail: fc.boolean(),
        quote: fc.boolean(),
        align: fc.constantFrom("---", ":--", "--:", ":-:"),
      })
      .map(({ cols, header, rows, lead, trail, quote, align }) => {
        // GFM needs a pipe to see one column as a table.
        const [l, t] = cols === 1 ? [true, true] : [lead, trail];
        const lines = [header, Array(3).fill(align), ...rows].map(
          (cs) => `${quote ? "> " : ""}${l ? "| " : ""}${cs.slice(0, cols).join(" | ")}${t ? " |" : ""}`,
        );
        return { kind: "block" as const, long: `Intro:\n\n${lines.join("\n")}` };
      });
    const fence = fc
      .tuple(cells, fc.boolean())
      .map(([cs, tableLike]) => ({
        kind: "block" as const,
        long: `Intro:\n\n\`\`\`sh\n${tableLike ? `${cs.join(" | ")}\n--- | --- | ---` : cs.join(" ")}\n\`\`\``,
      }));
    const prose = fc
      .tuple(words(1, 4), fc.option(cells, { nil: undefined }))
      .map(([text, code]) => ({
        kind: "prose" as const,
        // A fence holding a delimiter row is code, not a table, even with no blank line after it.
        long: code === undefined ? `Intro: ${text}` : `Intro:\n\`\`\`\n${code.join(" | ")}\n--- | --- | ---\n\`\`\`\n${text}`,
        last: text.split(" ").at(-1)!,
      }));
    fc.assert(
      fc.property(fc.oneof(table, fence, prose), fc.constantFrom("", "\n"), (ending, newline) => {
        const text = `{{Intro|${ending.long}${newline}}} Done.`;
        const saved = linkedMarkdown(parse(withAnswers(text, [{ key: "Intro", text: "Zanswer" }])), opened);
        const streaming = linkedMarkdown(parse(text), {
          ...opened,
          deepen: { progress: () => ({ elapsedMs: 0, partial: "Zanswer" }) },
        });
        for (const md of [saved, streaming]) {
          const rendered = marked.parse(md, { async: false }) as string;
          expect(rendered.replace(/<table>[\s\S]*?<\/table>|<pre>[\s\S]*?<\/pre>/g, "")).toContain("✦ Zanswer");
          if (ending.kind === "prose" && newline === "") expect(rendered).toContain(`${ending.last} ✦ Zanswer`);
        }
      }),
    );
  });

  // eb7d355: a pipe-less sentence takes ✦ answers like any stretch: they go in after it, in order, and its words stay.
  test("answers to a pipe-less sentence go in after it", () => {
    const doc = fc.record({
      prefix: fc.constantFrom("", "- ", "Earlier one. "),
      lead: fc.tuple(words(1, 3), fc.constantFrom("", ".")).map(([ws, end]) => ws + end),
      sentence: words(3, 5).map((s) => `${s}.`),
      after: fc.constantFrom("", " Next."),
      count: fc.integer({ min: 1, max: 3 }),
    });
    fc.assert(
      fc.property(doc, ({ prefix, lead, sentence, after, count }) => {
        const text = `${prefix}${lead} {{${sentence}}}${after}`;
        const [stretch] = stretches(parse(text));
        const key = stretch!.key;
        const answers = Array.from({ length: count }, (_, i) => ({ key, text: `Q${i}Q.` }));
        const parts = parse(withAnswers(text, answers));
        expect(stretches(parts).filter(isLinkable).map((s) => s.key)[0]).toBe(key);
        expect(writeOpen(parts)).toBe(`${prefix}${lead} ${sentence}${answers.map((a) => ` ✦ ${a.text}`).join("")}${after}`);
      }),
    );
  });
});
