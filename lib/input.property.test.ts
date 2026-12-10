import { expect, test } from "bun:test";
import fc, { type Arbitrary } from "fast-check";
import { fieldStops, type AskField } from "./ask-form";
import { answerSteps, appliedAfter, KEYS, type Applied, type Step } from "./input";
import type { AskEntry } from "./transcript";

type Choice = Extract<AskField, { kind: "choice" }>;
type Body = { id: string; values: Record<string, unknown>; other: Record<string, string> };
/** What omp holds in one field: its picks, its Other input, its text, and the two cursors. */
type Held = { checked: Set<number>; other: string; otherCursor: number; otherChosen: boolean; text: string; cursor: number };

/** omp's row for a group's free-text Other input. */
const OTHER = -1;
const EDITS: Record<string, true> = { "ctrl+e": true, "ctrl+u": true, "ctrl+k": true };
const dropdown = (f: AskField): f is Choice & { select: true; multi: false } => f.kind === "choice" && f.select && !f.multi;

/** What omp submits for a choice field (html-form/data.ts): its picked enabled options, and Other's text when chosen. */
function choiceValue(f: Choice, checked: Iterable<number>, other: string | undefined): unknown {
  const picked = new Set(checked);
  const picks = f.options.flatMap((o, i) => (picked.has(i) && !o.disabled ? [o.value] : []));
  const typed = f.other ? other?.trim() : undefined;
  if (f.multi && f.options.length > 1) return typed ? [...picks, typed] : picks;
  return typed || picks[0];
}

/** A line editor's Ctrl+E (to line end), Ctrl+U (delete to line start; at it, join the line above) and Ctrl+K (to line end; at it, join the line below). */
function edit(text: string, cursor: number, key: string): [string, number] {
  const start = cursor === 0 ? 0 : text.lastIndexOf("\n", cursor - 1) + 1;
  const newline = text.indexOf("\n", cursor);
  const end = newline === -1 ? text.length : newline;
  if (key === "ctrl+e") return [text, end];
  if (key === "ctrl+u") {
    if (cursor > start) return [text.slice(0, start) + text.slice(cursor), start];
    return cursor > 0 ? [text.slice(0, cursor - 1) + text.slice(cursor), cursor - 1] : [text, cursor];
  }
  if (cursor < end) return [text.slice(0, cursor) + text.slice(end), cursor];
  return cursor < text.length ? [text.slice(0, cursor) + text.slice(cursor + 1), cursor] : [text, cursor];
}

/**
 * omp 19.4's ask form dialog (coding-agent ui/forms/html-form/model.ts) for the keys the phone sends;
 * `landsOnPick` false is omp 18, whose Tab lands on a group's first row. A key the stop it reaches
 * wouldn't take, or a row move out of its field after a send's opening Up, throws: the phone relies on neither.
 */
class Dialog {
  held: Held[];
  active: number | "submit" = "submit";
  row = 0;
  submitted: Record<string, unknown> | undefined;

  constructor(
    readonly fields: AskField[],
    readonly landsOnPick: boolean,
  ) {
    this.held = fields.map((f) => {
      const checked = f.kind === "choice" ? f.options.flatMap((o, i) => (o.checked ? [i] : [])) : [];
      // A radio group or dropdown holds the last option the form checked.
      const kept = f.kind === "choice" && !f.multi ? checked.slice(-1) : checked;
      return { checked: new Set(kept), other: "", otherCursor: 0, otherChosen: false, text: f.kind === "text" ? f.value : "", cursor: 0 };
    });
    const first = fields.findIndex((_, i) => this.reachable(i));
    if (first !== -1) this.land(first);
  }

  clone(): Dialog {
    const copy = new Dialog(this.fields, this.landsOnPick);
    copy.held = this.held.map((h) => ({ ...h, checked: new Set(h.checked) }));
    copy.active = this.active;
    copy.row = this.row;
    return copy;
  }

  rows(i: number): number[] {
    const f = this.fields[i];
    if (f.kind !== "choice") return [];
    const rows = f.options.flatMap((o, n) => (o.disabled ? [] : [n]));
    return f.other && !dropdown(f) ? [...rows, OTHER] : rows;
  }

  reachable(i: number): boolean {
    return this.fields[i].kind === "text" || this.rows(i).length > 0;
  }

  step(from: number, dir: number): number | undefined {
    for (let i = from + dir; i >= 0 && i < this.fields.length; i += dir) if (this.reachable(i)) return i;
  }

  land(i: number, how: "answer" | "first" | "last" = "answer"): void {
    const f = this.fields[i];
    const h = this.held[i];
    const rows = this.rows(i);
    let row = 0;
    if (dropdown(f)) row = [...h.checked][0] ?? rows[0] ?? 0;
    else if (f.kind === "choice") {
      if (how === "last") row = rows[rows.length - 1];
      else if (how === "first" || !this.landsOnPick) row = rows[0];
      else {
        const typed = f.other && h.other.trim() !== "" && (f.multi || h.checked.size === 0);
        row = rows.find((r) => h.checked.has(r)) ?? (typed ? OTHER : rows[0]);
      }
    }
    this.active = i;
    this.row = row;
  }

  next(): void {
    if (this.active === "submit") return;
    const to = this.step(this.active, 1);
    if (to === undefined) this.active = "submit";
    else this.land(to);
  }

  previous(): void {
    const to = this.step(this.active === "submit" ? this.fields.length : this.active, -1);
    if (to !== undefined) this.land(to);
    else if (this.active !== "submit") this.land(this.active);
  }

  /** Up or Down between rows; past a field's first or last row it moves to the neighbouring field. */
  moveRow(dir: number, strict: boolean): void {
    const at = this.active;
    if (at !== "submit" && !dropdown(this.fields[at])) {
      const rows = this.rows(at);
      const to = rows.indexOf(this.row) + dir;
      if (to >= 0 && to < rows.length) {
        this.row = rows[to];
        return;
      }
    }
    if (strict) throw new Error(`${dir < 0 ? "Up" : "Down"} left field ${String(at)}`);
    const to = this.step(at === "submit" ? this.fields.length : at, dir);
    if (to !== undefined) this.land(to, dir < 0 ? "last" : "first");
    else if (dir > 0 && at !== "submit") this.active = "submit";
  }

  pick(i: number, n: number): void {
    const f = this.fields[i];
    const h = this.held[i];
    if (f.kind !== "choice" || f.options[n]?.disabled !== false) return;
    if (f.multi) {
      if (h.checked.has(n)) h.checked.delete(n);
      else h.checked.add(n);
    } else {
      h.checked = new Set([n]);
      h.otherChosen = false;
    }
  }

  /** Other's text: in a radio group, text there clears the pick and answers instead. */
  setOther(i: number, text: string, cursor: number): void {
    const f = this.fields[i];
    const h = this.held[i];
    const typed = text.trim() !== "";
    if (f.kind === "choice" && f.multi) h.otherChosen ||= typed;
    else if (typed) {
      h.checked = new Set();
      h.otherChosen = true;
    }
    h.other = text;
    h.otherCursor = cursor;
  }

  press(key: string, strict: boolean): void {
    if (KEYS[key] !== true) throw new Error(`${key} isn't a key the server sends`);
    const at = this.active;
    if (at === "submit") {
      if (key === "Enter") this.submitted = this.data();
      else if (key === "shift+Tab") this.previous();
      else if (strict) throw new Error(`${key} on Submit`);
      else if (key === "Up") this.moveRow(-1, false);
      // Tab there hands the keys back to the desktop's composer; Down does nothing.
      return;
    }
    const f = this.fields[at];
    const h = this.held[at];
    if (key === "Tab") return this.next();
    if (key === "shift+Tab") return this.previous();
    if (key === "Up" || key === "Down") {
      const dir = key === "Up" ? -1 : 1;
      if (f.kind === "text" && strict) throw new Error(`${key} in text field ${at}`);
      if (f.kind === "text" && f.multiline) {
        const lines = h.text.split("\n");
        const line = h.text.slice(0, h.cursor).split("\n").length - 1;
        const column = h.cursor - (h.text.lastIndexOf("\n", h.cursor - 1) + 1);
        if (line + dir >= 0 && line + dir < lines.length) {
          const offset = lines.slice(0, line + dir).reduce((sum, l) => sum + l.length + 1, 0);
          h.cursor = offset + Math.min(column, lines[line + dir].length);
          return;
        }
      }
      return this.moveRow(dir, strict);
    }
    if (f.kind === "text") {
      if (EDITS[key] !== true) throw new Error(`${key} in text field ${at}`);
      [h.text, h.cursor] = edit(h.text, h.cursor, key);
      return;
    }
    if (dropdown(f)) {
      if (key !== "Left" && key !== "Right") throw new Error(`${key} on dropdown ${at}`);
      const rows = this.rows(at);
      const now = rows.indexOf([...h.checked][0] ?? rows[0]);
      const to = rows[Math.max(0, Math.min(rows.length - 1, now + (key === "Left" ? -1 : 1)))];
      this.pick(at, to);
      this.row = to;
      return;
    }
    if (this.row === OTHER) {
      if (EDITS[key] !== true) throw new Error(`${key} in field ${at}'s Other input`);
      const [text, cursor] = edit(h.other, h.otherCursor, key);
      this.setOther(at, text, cursor);
      return;
    }
    if (key !== "space") throw new Error(`${key} on option row ${this.row} of field ${at}`);
    this.pick(at, this.row);
  }

  /** Text the server types: it goes where the cursor is, one line unless the field is a textarea. */
  type(text: string): void {
    const at = this.active;
    if (at === "submit") throw new Error("text typed on Submit");
    const f = this.fields[at];
    const h = this.held[at];
    if (f.kind === "text") {
      const t = f.multiline ? text.replace(/\r\n?/g, "\n") : text.replace(/\r?\n/g, " ");
      h.text = h.text.slice(0, h.cursor) + t + h.text.slice(h.cursor);
      h.cursor += t.length;
      return;
    }
    if (dropdown(f) || this.row !== OTHER) throw new Error(`text typed on option row ${this.row} of field ${at}`);
    const t = text.replace(/\r?\n/g, " ");
    this.setOther(at, h.other.slice(0, h.otherCursor) + t + h.other.slice(h.otherCursor), h.otherCursor + t.length);
  }

  /** One send: its opening Up may go anywhere, every key after it must land where the server counted. */
  run(steps: Step[]): void {
    let opening = true;
    for (const s of steps) {
      if ("text" in s) this.type(s.text);
      else
        for (const k of s.keys) {
          this.press(k, !opening);
          opening = false;
        }
    }
  }

  data(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    this.fields.forEach((f, i) => {
      const h = this.held[i];
      const value = f.kind === "text" ? h.text : choiceValue(f, h.checked, h.otherChosen ? h.other : undefined);
      if (f.name && value !== undefined) out[f.name] = value;
    });
    return out;
  }
}

/**
 * What omp should submit after the phone's `body`: each field it answers as answered (a choice
 * group's Other text in place of a radio pick, beside box picks), every Other text as the body has
 * it, and every other field as `before` held it.
 */
function expected(before: Dialog, body: Body): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  before.fields.forEach((f, i) => {
    const h = before.held[i];
    const given = Object.hasOwn(body.values, f.name) ? body.values[f.name] : undefined;
    let value: unknown;
    if (f.kind === "text") value = given === undefined ? h.text : f.multiline ? given : String(given).replace(/[\r\n]+/g, " ");
    else {
      const typed = f.other && !dropdown(f) ? (body.other[f.name] ?? "").trim().replace(/[\r\n]+/g, " ") : "";
      let checked = [...h.checked];
      if (given !== undefined && f.multi) {
        const wanted = given as string[];
        checked = [...checked.filter((n) => f.options[n].disabled), ...f.options.flatMap((o, n) => (!o.disabled && wanted.includes(o.value) ? [n] : []))];
      } else if (given !== undefined) checked = [f.options.findIndex((o) => !o.disabled && o.value === given)];
      if (typed && !f.multi) checked = [];
      value = choiceValue(f, checked, typed || undefined);
    }
    if (f.name && value !== undefined) out[f.name] = value;
  });
  return out;
}

const typed = fc.string({ unit: fc.constantFrom("a", "b", "é", " ", "\n"), maxLength: 8 });
const otherText = fc.string({ unit: fc.constantFrom("Z", "y", " ", "\n"), maxLength: 5 });

const option = fc.record({
  value: fc.constantFrom("", "a", "b", "c", "d", "on", "a b", "x&y", '"q"'),
  label: fc.constantFrom("A", "B", "x"),
  checked: fc.boolean(),
  disabled: fc.nat(3).map((n) => n === 0),
});
const options = fc.uniqueArray(option, { selector: (o) => o.value, maxLength: 5 });

// A browser strips newlines from an input's value; a textarea keeps them.
const textField = fc
  .record({ multiline: fc.boolean(), value: typed })
  .map(({ multiline, value }): AskField => ({ kind: "text", name: "", question: "", multiline, value: multiline ? value : value.replace(/\n/g, "") }));
const choiceField = (shapes: ("radio" | "box" | "select" | "multiselect")[]) =>
  fc.record({ shape: fc.constantFrom(...shapes), other: fc.boolean(), options }).map(({ shape, other, options }): AskField => {
    const select = shape === "select" || shape === "multiselect";
    return { kind: "choice", name: "", question: "", multi: shape === "box" || shape === "multiselect", select, other: other && !select && options.length >= 2, options };
  });
const anyField = fc.oneof(textField, choiceField(["radio", "box", "select", "multiselect"]));

/** A form of uniquely named fields; at least one is a stop, or omp's dialog opens on Submit and Tab there hands the keys back. */
const formOf = (field: Arbitrary<AskField>, maxLength = 5) =>
  fc
    .array(field, { minLength: 1, maxLength })
    .map((fields) => fields.map((f, i): AskField => ({ ...f, name: `f${i}` })))
    .filter((fields) => fields.some((f) => fieldStops(f) > 0));

/** A valid answer to `f` from the phone, or nothing when it has no stop (the server types nothing there). */
function answerOf(f: AskField): Arbitrary<unknown> | undefined {
  if (fieldStops(f) === 0) return;
  if (f.kind === "text") return typed;
  const enabled = f.options.flatMap((o) => (o.disabled ? [] : [o.value]));
  if (!enabled.length) return;
  return f.multi ? fc.shuffledSubarray(enabled) : fc.constantFrom(...enabled);
}

/** A body that answers some fields and types Other text into about half the choice groups. */
function bodyOf(fields: AskField[]): Arbitrary<Body> {
  const parts = fields.map((f) =>
    fc.record({
      value: fc.option(answerOf(f) ?? fc.constant(undefined), { nil: undefined }),
      other: f.kind === "choice" ? fc.option(otherText, { nil: undefined, freq: 2 }) : fc.constant(undefined),
    }),
  );
  return fc.tuple(...parts).map((ps) => {
    const body: Body = { id: "ask1", values: {}, other: {} };
    ps.forEach((p, i) => {
      if (p.value !== undefined) body.values[fields[i].name] = p.value;
      if (p.other !== undefined) body.other[fields[i].name] = p.other;
    });
    return body;
  });
}

/** What the desktop may do between sends without changing an answer: move between fields and rows. */
const wander = fc.array(fc.constantFrom("Tab", "shift+Tab", "Up", "Down"), { maxLength: 6 });

type Send = { body: Body; wander: string[] };
type Scenario = { fields: AskField[]; sends: Send[]; cursors: number[] };

const scenario = (form: Arbitrary<AskField[]>, sends: { minLength: number; maxLength: number }): Arbitrary<Scenario> =>
  form.chain((fields) =>
    fc.record({
      fields: fc.constant(fields),
      sends: fc.array(fc.record({ body: bodyOf(fields), wander }), sends),
      // Where the desktop left each text field's cursor: clearing must not depend on it.
      cursors: fc.array(fc.nat(20), { minLength: fields.length, maxLength: fields.length }),
    }),
  );

const RELEASES = { "19.4.11": true, "18.22.2": false } as const;
const RESTART = "restart omp so the phone knows its release, or answer in the Tern pane";

/**
 * Types each body into an omp 19 and an omp 18 dialog, as the server does: a send after the first
 * finds the form as the last one left it (omp refused it) and counts from `appliedAfter`. Each send
 * must submit what the phone answered. `unknown`: also send each body as a pane of unknown release,
 * which must refuse or type keys right for both.
 */
function play({ fields, sends, cursors }: Scenario, unknown = false): void {
  const ask: AskEntry = { role: "ask", id: "ask1", html: "", fields, question: "", answer: null, ts: 0 };
  const dialogs = Object.entries(RELEASES).map(([omp, landsOnPick]) => {
    const dialog = new Dialog(fields, landsOnPick);
    dialog.held.forEach((h, i) => (h.cursor = cursors[i] % (h.text.length + 1)));
    return { omp, dialog };
  });
  let applied: Applied | undefined;
  for (const { body, wander } of sends) {
    const keys: Record<string, Step[]> = {};
    const before: Dialog[] = [];
    for (const { omp, dialog } of dialogs) {
      for (const k of wander) dialog.press(k, false);
      before.push(dialog.clone());
      const want = expected(dialog, body);
      const steps = answerSteps(ask, body, applied, omp);
      if (typeof steps === "string") throw new Error(`${omp} refused: ${steps}`);
      keys[omp] = steps;
      dialog.run(steps);
      expect(dialog.submitted).toEqual(want);
      dialog.submitted = undefined;
    }
    if (unknown) {
      const steps = answerSteps(ask, body, applied, "");
      const [older, newer] = [JSON.stringify(keys["18.22.2"]), JSON.stringify(keys["19.4.11"])];
      if (typeof steps === "string") {
        expect(steps).toBe(RESTART);
        expect(older).not.toBe(newer);
      } else
        for (const dialog of before) {
          const want = expected(dialog, body);
          dialog.run(steps);
          expect(dialog.submitted).toEqual(want);
        }
    }
    applied = appliedAfter(ask, body, applied);
  }
}

// 1f0a8b0: one send's keys leave omp's form holding exactly the phone's answer, the fields it left out as they were, and submit it.
test("one send answers every field it names, and only those", () => {
  fc.assert(fc.property(scenario(formOf(anyField), { minLength: 1, maxLength: 1 }), (s) => play(s)));
});

// bc399c9: omp ≥ 19's Tab lands on a group's picked row (else its Other text, else its first row), and the keys count from there; an unknown release types only keys right for both 18 and 19.
test("rows are counted from where each release's Tab lands; an unknown release types only keys both take", () => {
  const preselected = formOf(choiceField(["radio", "box", "multiselect"]).filter((f) => f.kind === "choice" && f.options.some((o) => o.checked)), 4);
  fc.assert(fc.property(scenario(fc.oneof(preselected, formOf(anyField)), { minLength: 1, maxLength: 3 }), (s) => play(s, true)));
});

// 6ddbad4: a resend after omp refused the form leaves it holding the new answer: boxes, text and box Other text are counted from what the refused send typed.
test("a resend counts boxes, text and Other text from what the refused send typed", () => {
  const typedFields = formOf(fc.oneof(textField, choiceField(["box", "multiselect"])), 4);
  fc.assert(fc.property(scenario(fc.oneof(typedFields, formOf(anyField)), { minLength: 2, maxLength: 4 }), (s) => play(s)));
});

// 1d9a167: a resend that answers a radio group with neither a pick nor Other text leaves no Other text an earlier send typed to be submitted, and later sends count from no pick.
test("a resend empties a radio's earlier Other text when it neither picks nor types one", () => {
  const radios = formOf(choiceField(["radio"]).filter((f) => f.kind === "choice" && f.other), 3);
  const resend = radios.chain((fields) =>
    fc.record({
      fields: fc.constant(fields),
      // The first send types Other text, the second answers neither way, a third picks or types again.
      sends: fc.tuple(
        fc.record({ body: bodyOf(fields).map((b) => ({ ...b, other: Object.fromEntries(fields.map((f) => [f.name, `${b.other[f.name] ?? ""}Z`])) })), wander }),
        fc.record({ body: fc.constant({ id: "ask1", values: {}, other: {} }), wander }),
        fc.record({ body: bodyOf(fields), wander }),
      ),
      cursors: fc.constant(fields.map(() => 0)),
    }),
  );
  fc.assert(fc.property(resend, (s) => play(s)));
});
