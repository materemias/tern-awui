import { expect, test } from "bun:test";
import fc, { type Arbitrary } from "fast-check";
import { legacyAskHtml, parseAskForm, type AskField, type AskOption } from "./ask-form";

const squash = (s: string) => s.replace(/\s+/g, " ").trim();
const OTHER_LABEL = /^\s*other\b/i;

/** How a model may write the same form: quotes, character references, letter case, attribute spacing, `/>`. */
type Style = { quote: '"' | "'" | ""; refs: "none" | "dec" | "hex" | "named"; upper: boolean; tight: boolean; ws: string; selfClose: boolean; form: boolean };

const NAMED: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;", "é": "&eacute;" };

/** `s` as HTML source: `&`, `<` and `escape` always as references, other punctuation too when the style says so. */
function encode(s: string, style: Style, escape: string): string {
  let out = "";
  for (const c of s) {
    const must = c === "&" || c === "<" || escape.includes(c);
    if (!must && (style.refs === "none" || !/[^A-Za-z0-9\s]/.test(c))) out += c;
    else if (style.refs === "dec") out += `&#${c.codePointAt(0)};`;
    else if (style.refs === "hex") out += `&#x${c.codePointAt(0)!.toString(16)};`;
    else out += NAMED[c] ?? `&#${c.codePointAt(0)};`;
  }
  return out;
}

type Attr = [string, string | true];

function tag(name: string, attrs: Attr[], style: Style, empty = false): string {
  let out = `<${style.upper ? name.toUpperCase() : name}`;
  let quoted = false;
  for (const [key, value] of attrs) {
    out += quoted && style.tight ? "" : style.ws;
    out += style.upper ? key.toUpperCase() : key;
    quoted = false;
    if (value === true) continue;
    const bare = encode(value, style, "\"'=<>`");
    if (style.quote === "" && /^[^\s"'=<>`]+$/.test(bare)) out += `=${bare}`;
    else {
      const q = style.quote || '"';
      out += `=${q}${encode(value, style, q)}${q}`;
      quoted = true;
    }
  }
  return `${out}${empty && style.selfClose ? " /" : ""}>`;
}

const end = (name: string, style: Style) => `</${style.upper ? name.toUpperCase() : name}>`;

type Wrap = "" | "div" | "p" | "fieldset" | "li" | "td";
type Box = { t: "box"; type: "radio" | "checkbox"; name: string; value: string | undefined; label: string; checked: boolean; disabled: boolean; how: "wrap" | "for" | "after" | "aria" | "bare" };
type Line = { t: "line"; name: string; type: string | undefined; value: string | undefined; caption: string | undefined };
type Area = { t: "area"; name: string; value: string; lead: boolean };
type Drop = { t: "select"; name: string; multiple: boolean; close: boolean; options: { value: string | undefined; text: string; selected: boolean; disabled: boolean }[] };
type Noise = { t: "noise"; html: string };
type Token = (Box | Line | Area | Drop | Noise) & { wrap: Wrap };

/** Markup that holds no field omp's dialog walks. */
const NOISE = [
  `<input type="hidden" name="h" value="1">`,
  `<input type="submit" value="Go">`,
  `<input type="reset">`,
  `<input type="button" value="b">`,
  `<input type="image" src="i.png">`,
  `<input type="file" name="f">`,
  `<button type="button"><input name="inbtn"></button>`,
  `<!-- <input name="c"> -->`,
  `<script>var s = "<input name=s>";</script>`,
  `<style>input { color: red }</style>`,
  `<template><input name="tpl"></template>`,
  `<noscript><input name="ns"></noscript>`,
  `<p>Some <b>bold</b> &amp; more</p>`,
  `<br>`,
  `<hr>`,
  `<img src="a.png" alt="pic">`,
  `<!DOCTYPE html>`,
];

function render(token: Token, k: number, style: Style): string {
  const text = (s: string) => encode(s, style, "");
  const name: Attr[] = "name" in token && token.name ? [["name", token.name]] : [];
  let html: string;
  switch (token.t) {
    case "box": {
      const id = `c${k}`;
      const input = tag(
        "input",
        [
          ["type", style.upper ? token.type.toUpperCase() : token.type],
          ...name,
          ...(token.value === undefined ? [] : [["value", token.value] as Attr]),
          ...(token.checked ? [["checked", true] as Attr] : []),
          ...(token.disabled ? [["disabled", true] as Attr] : []),
          ...(token.how === "for" || token.how === "after" ? [["id", id] as Attr] : []),
          ...(token.how === "aria" ? [["aria-label", token.label] as Attr] : []),
        ],
        style,
        true,
      );
      const label = `${tag("label", [["for", id]], style)}${text(token.label)}${end("label", style)}`;
      html =
        token.how === "wrap" ? `${tag("label", [], style)}${input} ${text(token.label)}${end("label", style)}`
        : token.how === "for" ? label + input
        : token.how === "after" ? input + label
        : input;
      break;
    }
    case "line": {
      const input = tag("input", [...(token.type ? [["type", token.type] as Attr] : []), ...name, ...(token.value === undefined ? [] : [["value", token.value] as Attr])], style, true);
      html = token.caption === undefined ? input : `${tag("label", [], style)}${text(token.caption)} ${input}${end("label", style)}`;
      break;
    }
    case "area":
      html = `${tag("textarea", name, style)}${token.lead ? "\n" : ""}${text(token.value)}${end("textarea", style)}`;
      break;
    case "select": {
      const options = token.options.map((o) => {
        const attrs: Attr[] = [...(o.value === undefined ? [] : [["value", o.value] as Attr]), ...(o.selected ? [["selected", true] as Attr] : []), ...(o.disabled ? [["disabled", true] as Attr] : [])];
        return `${tag("option", attrs, style)}${text(o.text)}${token.close ? end("option", style) : ""}`;
      });
      html = `${tag("select", [...name, ...(token.multiple ? [["multiple", true] as Attr] : [])], style)}${options.join("")}${end("select", style)}`;
      break;
    }
    case "noise":
      html = token.html;
  }
  switch (token.wrap) {
    case "":
      return html;
    case "fieldset":
      return `<fieldset><legend>Section ${k}</legend>${html}</fieldset>`;
    case "li":
      return `<ul><li>${html}</ul>`;
    case "td":
      return `<table><tr><td>${html}</td></tr></table>`;
    default:
      return `<${token.wrap}>${html}</${token.wrap}>`;
  }
}

/** The form; inside a `<form>`, controls before and after it aren't the ask's. */
function html(tokens: Token[], style: Style): string {
  const body = tokens.map((t, k) => render(t, k, style)).join("\n");
  return style.form ? `<p>Before</p><input name="outside" value="x"><form method="post">${body}</form><select name="after"><option>z</select>` : body;
}

type Parsed = Omit<Extract<AskField, { kind: "text" }>, "question"> | Omit<Extract<AskField, { kind: "choice" }>, "question">;

/**
 * The fields the form holds, in the order of their first control: each text input, textarea and
 * dropdown, and each radio or checkbox group (one per type and name) with its controls' options in
 * document order. A group of two or more options gets a free-text Other unless one is labelled Other.
 */
function fieldsOf(tokens: Token[]): Parsed[] {
  const fields: Parsed[] = [];
  const groups = new Map<string, Extract<Parsed, { kind: "choice" }>>();
  for (const t of tokens) {
    if (t.t === "box") {
      const own = t.how === "bare" ? "" : squash(t.label);
      const option: AskOption = { value: t.value ?? "on", label: own || (t.value ?? t.name), checked: t.checked, disabled: t.disabled };
      const key = `${t.type}\0${t.name}`;
      const group = groups.get(key);
      if (group) group.options.push(option);
      else {
        const field = { kind: "choice" as const, name: t.name, multi: t.type === "checkbox", select: false, other: false, options: [option] };
        groups.set(key, field);
        fields.push(field);
      }
    } else if (t.t === "line") fields.push({ kind: "text", name: t.name, multiline: false, value: t.value ?? "" });
    else if (t.t === "area") fields.push({ kind: "text", name: t.name, multiline: true, value: `${t.lead ? "\n" : ""}${t.value}`.replace(/^\r?\n/, "") });
    else if (t.t === "select") {
      const options = t.options.map((o) => ({ value: o.value ?? squash(o.text), label: squash(o.text), checked: o.selected, disabled: o.disabled }));
      // A single dropdown shows its first enabled option when none is selected.
      if (!t.multiple && !options.some((o) => o.checked)) {
        const first = options.find((o) => !o.disabled);
        if (first) first.checked = true;
      }
      fields.push({ kind: "choice", name: t.name, multi: t.multiple, select: true, other: false, options });
    }
  }
  for (const f of fields) if (f.kind === "choice" && !f.select && f.options.length >= 2) f.other = !f.options.some((o) => OTHER_LABEL.test(o.label));
  return fields;
}

const chars = (units: string[], maxLength: number) => fc.string({ unit: fc.constantFrom(...units), maxLength });
const value = chars(["a", "b", " ", "\n", "&", "<", ">", '"', "'", "é", "=", "/", "`", "&amp;", "#"], 6);
const label = chars(["A", "b", " ", "\n", "&", "<", ">", '"', "'", "é", "Other", "other ", "/"], 4);
const name = fc.constantFrom("a", "b", "a b", "q&r", "é", "", 'x"y');
/** Mostly two names, so radio and checkbox controls meet: they group by type and name across the form. */
const groupName = fc.oneof({ weight: 3, arbitrary: fc.constantFrom("a", "q&r") }, { weight: 1, arbitrary: name });
const wrap = fc.constantFrom<Wrap>("", "", "div", "p", "fieldset", "li", "td");

const token: Arbitrary<Token> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ t: fc.constant("box" as const), type: fc.constantFrom("radio" as const, "checkbox" as const), name: groupName, value: fc.option(value, { nil: undefined }), label, checked: fc.boolean(), disabled: fc.boolean(), how: fc.constantFrom("wrap" as const, "for" as const, "after" as const, "aria" as const, "bare" as const), wrap }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("line" as const), name, type: fc.constantFrom(undefined, "text", "number", "email", "Date", "PASSWORD"), value: fc.option(value, { nil: undefined }), caption: fc.option(label, { nil: undefined }), wrap }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("area" as const), name, value, lead: fc.boolean(), wrap }) },
  {
    weight: 1,
    arbitrary: fc.record({
      t: fc.constant("select" as const),
      name,
      multiple: fc.boolean(),
      close: fc.boolean(),
      options: fc.array(fc.record({ value: fc.option(value, { nil: undefined }), text: label, selected: fc.boolean(), disabled: fc.boolean() }), { maxLength: 4 }),
      wrap,
    }),
  },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("noise" as const), html: fc.constantFrom(...NOISE), wrap }) },
);

const style: Arbitrary<Style> = fc.record({
  quote: fc.constantFrom('"' as const, "'" as const, "" as const),
  refs: fc.constantFrom("none" as const, "dec" as const, "hex" as const, "named" as const),
  upper: fc.boolean(),
  tight: fc.boolean(),
  ws: fc.constantFrom(" ", "\n  ", "\t"),
  selfClose: fc.boolean(),
  form: fc.boolean(),
});

const withoutQuestion = (fields: AskField[]) => fields.map(({ question: _, ...f }) => f);

// 1f0a8b0: however a model writes a form, parsing finds every control once, as a browser and omp's dialog read it: groups by type and name, options in document order, values decoded.
test("parseAskForm finds each control of the form once, with the value a browser would post", () => {
  fc.assert(
    fc.property(fc.array(token, { maxLength: 8 }), style, (tokens, s) => {
      expect(withoutQuestion(parseAskForm(html(tokens, s)))).toEqual(fieldsOf(tokens));
    }),
  );
});

type Question = { id?: string; question: string; options?: (string | { label: string; description?: string })[]; multi?: boolean; recommended?: number };

const question: Arbitrary<Question> = fc.record(
  {
    id: fc.constantFrom("", "db", "a b", 'x"y', "<id>", "q&a", "é"),
    question: label,
    options: fc.array(fc.oneof(label, fc.record({ label, description: label }, { requiredKeys: ["label"] })), { maxLength: 4 }),
    multi: fc.boolean(),
    recommended: fc.integer({ min: -1, max: 4 }),
  },
  { requiredKeys: ["question"] },
);

// bc399c9: a question list becomes the form omp 19 builds from it: one field per question under its name, each option's label its value, the recommended one checked.
test("legacyAskHtml turns each question into the field omp 19 asks it as", () => {
  const names = (qs: Question[]) => qs.map((q, n) => (q.id ? q.id : `q${n + 1}`));
  const questions = fc.array(question, { minLength: 1, maxLength: 4 }).filter((qs) => new Set(names(qs)).size === qs.length);
  fc.assert(
    fc.property(questions, (qs) => {
      const fields = parseAskForm(legacyAskHtml(qs)!);
      expect(fields.map((f) => f.name)).toEqual(names(qs));
      qs.forEach((q, n) => {
        const f = fields[n];
        const options = q.options ?? [];
        if (!options.length) {
          expect(f).toMatchObject({ kind: "text", multiline: true, value: "" });
          return;
        }
        const labels = options.map((o) => (typeof o === "string" ? { label: o } : o));
        expect(f).toMatchObject({
          kind: "choice",
          multi: q.multi === true,
          select: false,
          options: labels.map((o, i) => ({
            value: o.label,
            label: squash(`${o.label}${o.description === undefined ? "" : ` \u2014 ${o.description}`}`) || o.label,
            checked: q.recommended === i,
            disabled: false,
          })),
        });
        if (squash(q.question)) expect(f.question).toBe(squash(q.question));
      });
    }),
  );
});
