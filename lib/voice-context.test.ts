import { expect, test } from "bun:test";
import { voiceContext } from "./voice-context";

test("a /btw steer reaches the voice model as the user's via /btw, a collab guest's prompt as the guest's", () => {
  const context = voiceContext([
    { role: "user", text: "fix the build" },
    { role: "assistant", text: "Fixed." },
    { role: "user", text: "also check the docs", via: "btw" },
    { role: "user", text: "and the changelog", via: "guest" },
  ]);
  expect(context).toBe("User: fix the build\nAssistant: Fixed.\nUser via /btw: also check the docs\nGuest: and the changelog");
});
