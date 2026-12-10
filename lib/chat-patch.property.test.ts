import { expect, test } from "bun:test";
import fc from "fast-check";
import { applyChatPatch, chatKeys, chatUpdate, type ChatPatch } from "./chat-patch";

type Entry = { role: string; text: string; ts: number };
type Chat = { entries: Entry[]; note?: string };

const range = (from: number, to: number): Entry[] =>
  Array.from({ length: Math.max(to - from, 0) }, (_, i) => ({ role: "assistant", text: `Answer number ${from + i}, long enough to be worth not resending.`, ts: from + i }));

/**
 * Two copies of the open chat as a working turn leaves them: the window slid by `shift` entries,
 * `grow` new ones at the end, the last `rewrite` rewritten (a streamed tool group growing).
 */
const copies = fc
  .record({ start: fc.nat(40), len: fc.integer({ min: 1, max: 80 }), shift: fc.nat(6), grow: fc.nat(4), rewrite: fc.nat(3), note: fc.constantFrom(undefined, "a", "b") })
  .map(({ start, len, shift, grow, rewrite, note }) => {
    const before: Chat = { entries: range(start, start + len) };
    const entries = range(start + shift, start + len + grow);
    for (let i = Math.max(entries.length - rewrite, 0); i < entries.length; i++) entries[i] = { ...entries[i], text: `${entries[i].text} (edited)` };
    const after: Chat = note === undefined ? { entries } : { entries, note };
    return { before, after };
  });

/** A value that isn't a whole, non-negative number. */
const notACount = fc.oneof(
  fc.double({ noInteger: true }),
  fc.integer({ max: -1 }),
  fc.constantFrom<unknown>(Number.NaN, Number.POSITIVE_INFINITY, "3", "0", null, undefined, true, []),
);

// b38bab9: a patch that rebuilds the newer copy is refused, never half-applied, once one of its positions isn't a whole, non-negative number
test("a patch applies as sent, and not at all with a position that isn't a whole, non-negative number", () => {
  fc.assert(
    fc.property(copies, fc.constantFrom("base", "drop", "keep"), notACount, ({ before, after }, field, bad) => {
      const sent = chatUpdate(after, chatKeys(after), chatKeys(before));
      fc.pre(sent?.[0] === "chatpatch");
      const patch = sent![1] as ChatPatch<Chat>;
      expect(applyChatPatch(before, patch)).toEqual(after);
      expect(applyChatPatch(before, { ...patch, [field]: bad })).toBeNull();
    }),
  );
});
