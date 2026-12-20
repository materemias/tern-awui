// The phone's session composer and prompt actions: mirrored drafts, sends, follow-ups and Rewind.
import { describe, expect, test } from "bun:test";
import { CHROMIUM, bodies, sessionTests, skipAhead, until } from "./helpers";

describe.skipIf(!CHROMIUM)("phone session: composer and prompts", () => {
  const session = sessionTests();

  test("typing mirrors a draft to omp; send presses Enter once and clears the composer", session(async ({ s, agent, app }) => {
    const { page } = app;
    agent.inbox = [];
    s.clearCalls();
    await page.locator("textarea").pressSequentially("Please fix this");
    await until(() => agent.snapshot.text === "Please fix this", "mirrored draft");
    const drafts = agent.inbox.filter((m) => m.t === "set").map((m) => m.text);
    expect(drafts.length).toBeGreaterThan(0);
    expect(drafts.at(-1)).toBe("Please fix this");
    expect(drafts.every((t) => typeof t === "string" && "Please fix this".startsWith(t))).toBe(true);
    const response = page.waitForResponse((r) => r.url().endsWith("/submit"));
    await page.getByRole("button", { name: "Send", exact: true }).click();
    expect((await response).status()).toBe(200);
    await until(async () => (await page.locator("textarea").inputValue()) === "", "cleared composer");
    expect(s.calls()).toEqual([["send", "1", "keys", "Enter"]]);
    expect(bodies(app, "/api/blocks/1/submit")).toEqual([{ text: "Please fix this", id: expect.any(String) }]);
    agent.report({ text: "Desktop correction" });
    // The composer adopts it once the phone's edits have been quiet for 800 ms.
    await skipAhead(app, 800);
    await until(async () => (await page.locator("textarea").inputValue()) === "Desktop correction", "desktop draft adopted");
  }));

  test("two taps in the same event turn submit only once", session(async ({ s, agent, app }) => {
    const { page } = app;
    s.clearCalls();
    app.posts.length = 0;
    await page.locator("textarea").fill("Only once");
    await until(() => agent.snapshot.text === "Only once", "draft synced");
    const response = page.waitForResponse((r) => r.url().endsWith("/submit"));
    // Real DOM clicks in the same task: no render can disable the button between them.
    await page.getByRole("button", { name: "Send", exact: true }).evaluate((button) => {
      (button as HTMLButtonElement).click();
      (button as HTMLButtonElement).click();
    });
    expect((await response).status()).toBe(200);
    await until(async () => (await page.locator("textarea").inputValue()) === "", "send completed");
    expect(bodies(app, "/api/blocks/1/submit")).toEqual([{ text: "Only once", id: expect.any(String) }]);
    expect(s.calls()).toEqual([["send", "1", "keys", "Enter"]]);
  }));

  test("Rewind asks first: cancel does nothing, confirm submits the selected entry", session(async ({ s, agent, app }) => {
    const { page } = app;
    agent.report({ status: "idle", text: "" });
    await page.getByPlaceholder("Ask for changes or send a follow-up").waitFor();
    const prompt = page.locator(".msg.user", { hasText: "Fix the build" });
    await prompt.click();
    s.clearCalls();
    agent.inbox = [];
    app.posts.length = 0;
    let question = "";
    page.once("dialog", async (dialog) => { question = dialog.message(); await dialog.dismiss(); });
    await prompt.getByRole("button", { name: "Rewind" }).click();
    expect(question).toContain("Rewind to before this prompt?");
    expect(bodies(app, "/api/blocks/1/rewind")).toEqual([]);
    expect(s.calls()).toEqual([]);
    page.once("dialog", (dialog) => dialog.accept());
    const response = page.waitForResponse((r) => r.url().endsWith("/rewind"));
    await prompt.getByRole("button", { name: "Rewind" }).click();
    expect((await response).status()).toBe(200);
    expect(bodies(app, "/api/blocks/1/rewind")).toEqual([{ entry: s.prompt }]);
    expect((await agent.take("set")).text).toBe(`/tern-mobile-rewind ${s.prompt}`);
    expect(s.calls()).toEqual([["send", "1", "keys", "Enter"]]);
  }));

  test("follow-up sends a bridge message rather than terminal keys", session(async ({ s, agent, app }) => {
    const { page } = app;
    agent.report({ status: "working", text: "" });
    await page.getByPlaceholder("Steer the agent…").waitFor();
    await page.locator("textarea").fill("After this turn");
    s.clearCalls();
    await page.getByRole("button", { name: "Send after this turn", exact: true }).click();
    expect(await agent.take("send")).toMatchObject({ text: "After this turn", images: [], followUp: true });
    await until(async () => (await page.locator("textarea").inputValue()) === "", "follow-up sent");
    expect(s.calls()).toEqual([]);
  }));
});
