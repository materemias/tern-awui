// The phone's session transcript: markdown, folded work and todos, live text, queued steers and subagents.
import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { ASK_HTML, Extension } from "../server-harness";
import { Transcript, call } from "../fixtures";
import { CHROMIUM, sessionTests, texts } from "./helpers";

describe.skipIf(!CHROMIUM)("phone session: transcript", () => {
  const session = sessionTests();

  test("opening a session renders markdown, work folded behind the turn row, the latest todo and an answerable ask", session(async ({ app }) => {
    const { page } = app;
    await texts(page.locator(".assistant h2"), ["Build report"]);
    expect(await page.locator(".assistant strong").textContent()).toBe("compiler");
    await texts(page.locator(".assistant li"), ["Keep the API", "Add tests"]);
    // The finished turn folds its tool runs behind one row; its unfinished todo list stays in sight.
    expect(await page.locator("button.turn-work .turn-work-sum").textContent()).toMatch(/^Worked .*· 2 tools$/);
    expect(await page.locator(".tools").count()).toBe(0);
    expect(await page.locator(".todo[data-newest]").count()).toBe(1);
    await page.locator("button.turn-work").click();
    expect(await page.locator(".tools-head").textContent()).toContain("2 tools· 1 failedTracking tasks");
    expect(await page.locator(".tools > ul").count()).toBe(0);
    await page.locator(".tools-head").click();
    await texts(page.locator(".tool-name"), ["bash", "todo"]);
    expect(await page.locator(".tools li.err").textContent()).toBe("bash Running build");
    await texts(page.locator(".todo-mark"), ["✓", "▸", "!"]);
    expect(await page.locator(".todo-blocker").textContent()).toBe(" — Needs approval");
    await page.locator(".todo-head").click();
    await texts(page.locator(".todo-task"), []);
    expect(await page.locator(".todo-count").textContent()).toBe("1/3");
    await page.locator(".todo-head").click();
    await texts(page.locator(".ask legend"), ["Choose"]);
    expect(await page.locator(".ask input[type=radio]").first().isEnabled()).toBe(true);
    expect(await page.locator(".ask input[data-other=route]").getAttribute("placeholder")).toBe("Other: type your own");
  }));

  test("live text stays until the final transcript replaces it, and queued steers show their kind", session(async ({ s, agent, app }) => {
    const { page } = app;
    agent.send({ t: "live", text: "A **streaming** answer", done: false });
    await texts(page.locator(".live strong"), ["streaming"]);
    agent.send({ t: "live", text: "A **streaming** answer", done: true });
    expect((await page.locator(".live").textContent())?.trim()).toBe("A streaming answer");
    const leaf = s.transcript.say("A **finished** answer", 8000);
    appendFileSync(s.transcriptPath, s.transcript.lines().at(-1)! + "\n");
    agent.report({ leaf, queued: ["Check the tests", { text: "Then deploy", followUp: true }] });
    await texts(page.locator(".assistant").last().locator("strong"), ["finished"]);
    expect(await page.locator(".live").count()).toBe(0);
    await texts(page.locator(".queued-text"), ["Check the tests", "Then deploy"]);
    await texts(page.locator(".queued-mark"), ["↳", "→"]);
    agent.report({ queued: [] });
    await texts(page.locator(".queued"), []);
  }));

  test("replacing a bridge owner clears old live text without waiting for a transcript change", session(async ({ s, agent, app }) => {
    const { page } = app;
    agent.send({ t: "live", text: "Old owner's partial answer", done: false });
    await texts(page.locator(".live"), ["Old owner's partial answer"]);
    const transcript = await page.locator(".assistant:not(.live)").allTextContents();
    const replacement = new Extension(s, "1", "test/replacement");
    // Same session and leaf: no new transcript message can clear the old live text for us.
    expect(replacement.snapshot.sessionId).toBe(agent.snapshot.sessionId);
    expect(replacement.snapshot.leaf).toBe(agent.snapshot.leaf);
    await replacement.connect();
    await page.locator(".live").waitFor({ state: "detached", timeout: 1000 });
    await texts(page.locator("button.pick > span").first(), ["Replacement"]);
    expect(await page.locator(".assistant:not(.live)").allTextContents()).toEqual(transcript);
  }));

  test("the subagent strip opens a live read-only transcript and back returns to its session", session(async ({ s, agent, app }) => {
    const { page } = app;
    const dir = s.transcriptPath.slice(0, -6);
    mkdirSync(dir);
    const sub = new Transcript("scout", `${s.home}/alpha`);
    sub.user("Inspect the build", 1000);
    sub.say("The **config** is wrong.", 2000);
    sub.assistant([call("sub-ask", "ask", { html: ASK_HTML })], 3000, { stop: "toolUse" });
    writeFileSync(`${dir}/Scout.jsonl`, sub.text());
    agent.report({ jobs: [{ id: "job-1", type: "task", label: "Inspect build", agent: "Scout", since: Date.now() }] });
    await page.locator("a.job-open", { hasText: "Scout" }).click();
    await texts(page.locator(".sub-bar .title"), ["Scout"]);
    await texts(page.locator(".assistant strong"), ["config"]);
    expect(await page.locator(".sub-bar .row-meta").textContent()).toContain("running");
    expect(await page.locator("textarea, .composer, .user-acts, .ask button, .ask input").count()).toBe(0);
    expect(await page.locator(".ask-answer").textContent()).toBe("not answered");
    sub.say("Inspection done", 4000);
    appendFileSync(`${dir}/Scout.jsonl`, sub.lines().at(-1)! + "\n");
    await page.locator(".assistant", { hasText: "Inspection done" }).waitFor();
    await page.getByRole("link", { name: "Back to the session" }).click();
    await page.locator("textarea").waitFor();
    expect(page.url()).toBe(`${s.base}/#/b/1`);
    agent.report({ jobs: [] });
  }));

  test("queued Nerd Font markers render with the bundled symbols font without changing their text", session(async ({ agent, app }) => {
    const text = "1. \uea61 ponytail-audit and fix what you find\n2. \uf03e #1";
    const { page, context } = app;
    const chunks: string[] = [];
    page.on("request", (r) => {
      const block = /^\/symbols\/([0-9a-f]+)-[0-9a-f]{8}\.woff2$/.exec(new URL(r.url()).pathname)?.[1];
      if (block) chunks.push(block);
    });
    agent.report({ queued: [{ text, followUp: true }] });
    await texts(page.locator(".queued-text"), [text]);
    await page.evaluate(() => document.fonts.ready);
    const cdp = await context.newCDPSession(page);
    try {
      await cdp.send("DOM.enable");
      await cdp.send("CSS.enable");
      const { root } = await cdp.send("DOM.getDocument");
      const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector: ".queued-text" });
      const { fonts } = await cdp.send("CSS.getPlatformFontsForNode", { nodeId });
      // One platform font per chunk: the two markers sit in different 256-codepoint blocks.
      const custom = fonts.filter((font) => font.familyName === "Symbols Nerd Font" && font.isCustomFont);
      expect(custom.reduce((sum, font) => sum + font.glyphCount, 0)).toBe(2);
      // The markers fetch their two blocks' chunks only, not the whole font.
      expect(chunks.sort()).toEqual(["ea", "f0"]);
      expect(await page.locator(".queued-text").textContent()).toBe(text);
    } finally {
      await cdp.detach();
      agent.report({ queued: [] });
    }
  }));
});
