// The phone's session controls: answering an ask, the model picker and reloading an outdated extension.
import { describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync } from "node:fs";
import { resolve } from "node:path";
import { Extension } from "../server-harness";
import { CHROMIUM, bodies, sessionTests, texts } from "./helpers";

describe.skipIf(!CHROMIUM)("phone session: ask, model and extension", () => {
  const session = sessionTests();

  test("a one-group ask sends the tapped option and the matching Tern form keys", session(async ({ s, app }) => {
    s.clearCalls();
    const response = app.page.waitForResponse((r) => r.url().endsWith("/answer"));
    await app.page.locator(".ask label", { hasText: "B" }).click();
    expect((await response).status()).toBe(200);
    expect(bodies(app, "/api/blocks/1/answer")).toEqual([{ id: "ask1", values: { route: "b" }, other: {} }]);
    expect(s.calls()).toEqual([["send", "1", "keys", "Up", "shift+Tab", "shift+Tab", "Down", "space", "Tab", "Enter"]]);
    await app.page.locator(".ask.sent").waitFor();
    expect(await app.page.locator(".ask input[type=radio]").first().isDisabled()).toBe(true);
  }));

  test("model picker sends effort, priority, role and catalog model selections", session(async ({ agent, app }) => {
    const { page } = app;
    agent.inbox = [];
    await page.locator("button.pick").click();
    await page.locator(".sheet.mp").waitFor();
    await page.getByRole("button", { name: "High", exact: true }).click();
    expect((await agent.take("thinking")).level).toBe("high");
    await texts(page.locator(".mp-opt").first().locator("button.on"), ["High"]);
    await page.locator(".mp-opt").nth(1).getByRole("button", { name: "Fast", exact: true }).click();
    expect((await agent.take("tier")).tier).toBe("priority");
    await texts(page.locator(".mp-opt").nth(1).locator("button.on"), ["Fast"]);
    await page.locator(".mp-row", { has: page.locator(".mp-role", { hasText: "smart" }) }).click();
    expect((await agent.take("model")).spec).toBe("test/smart:high");
    await page.locator(".sheet.mp").waitFor({ state: "detached" });
    await page.locator("button.pick").click();
    await page.locator(".mp-provider").click();
    await page.locator(".mp-row", { has: page.locator(".mp-name", { hasText: /^Fast$/ }) }).click();
    expect((await agent.take("model")).spec).toBe("test/fast");
    await page.locator(".sheet.mp").waitFor({ state: "detached" });
    expect(await page.evaluate(() => localStorage.getItem("tern-mobile:recent-models"))).toBe('["test/fast"]');
    await page.locator("button.pick").click();
    await page.locator(".mp-section", { hasText: "Recent" }).waitFor();
    await page.getByPlaceholder("Search models").fill("no such model");
    await texts(page.locator(".mp-row"), []);
    await page.getByPlaceholder("Search models").fill("fast");
    await texts(page.locator(".mp-row .mp-name").last(), ["Fast"]);
    await page.keyboard.press("Escape");
    await page.locator(".sheet.mp").waitFor({ state: "detached" });
  }));

  test("an old extension explains the mismatch; a restartable idle omp offers a confirmed Reload", session(async ({ s, app }) => {
    const { page } = app;
    expect(await page.locator(".ext-session").textContent()).toContain("The installed file is outdated too");
    const dir = `${s.home}/.omp/agent/extensions`;
    mkdirSync(dir);
    symlinkSync(resolve(import.meta.dir, "../../omp-extension/tern-mobile.ts"), `${dir}/tern-mobile.ts`);
    const ext = new Extension(s, "4");
    ext.restart = true;
    ext.snapshot.status = "idle";
    await ext.connect();
    s.signal();
    await page.goto(`${s.base}/#/b/4`);
    await page.getByRole("button", { name: "Reload", exact: true }).waitFor();
    expect(await page.locator(".ext-session").textContent()).toContain("loaded an older tern-mobile extension");
    s.clearCalls();
    page.once("dialog", (dialog) => dialog.accept());
    const response = page.waitForResponse((r) => r.url().endsWith("/submit"));
    await page.getByRole("button", { name: "Reload", exact: true }).click();
    expect((await response).status()).toBe(200);
    expect((await ext.take("set")).text).toBe("/restart");
    expect(bodies(app, "/api/blocks/4/submit")).toEqual([{ text: "/restart" }]);
    expect(s.calls()).toEqual([["send", "4", "keys", "Enter"]]);
  }));
});
