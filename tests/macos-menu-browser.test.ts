import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium, webkit } from "playwright";
import { expect, it, onTestFinished } from "vitest";
import { openAssistantSettings } from "../src/assistant/personal/settings.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { createTask, updateTask } from "../src/core/tasks/tasks.ts";
import { createServer } from "../src/server/app.ts";
import { dashboardAccess, launchFile } from "../src/server/dashboard-access.ts";
import { startListening } from "../src/server/listen.ts";
import { rmRoot } from "./helpers/rm-root.ts";

const browserTest = process.env["MC_BROWSER_TEST"] === "1" ? it : it.skip;

for (const [name, browserType] of [["chromium", chromium], ["webkit", webkit]] as const) {
  browserTest(`${name} renders configured Sam and the Needs you queue from private launches`, async () => {
    const home = await mkdtemp(join(tmpdir(), "menu-browser-configured-"));
    onTestFinished(() => rmRoot(home));
    const root = join(home, "state");
    await ensureHarnessRepository(root);
    const config = join(home, "sam.json");
    await writeFile(config, JSON.stringify({
      inference: { api: "openai-completions", model: "synthetic-model", baseUrl: "http://127.0.0.1:1/v1" },
      dataDirectory: "sam-data", timeZone: "UTC"
    }));
    const sam = await openAssistantSettings(root, undefined, config, home, {});
    onTestFinished(() => sam.stop());
    expect(sam.origin).toMatch(/^http:\/\/\[::1\]:\d+$/);
    const task = await createTask(root, { title: "Synthetic menu review", description: "Review this deliverable", source: "manual" }, { skipCapture: true });
    await updateTask(root, task.id, current => ({ ...current, resolution: "completed", artifactHandoff: {
      version: 1, file: "summary.md", stepId: "draft", runId: "synthetic-run", createdAt: current.createdAt, status: "pending"
    } }));
    const access = dashboardAccess(root);
    const server = await startListening(access.protect(createServer({ root, testMode: true, sam })), 0, "127.0.0.1");
    onTestFinished(() => new Promise<void>(resolve => {
      server.closeAllConnections();
      server.close(() => resolve());
    }));
    const port = (server.address() as AddressInfo).port;
    const origin = `http://127.0.0.1:${port}`;
    await access.initialize(port);
    sam.pairDashboard(origin);
    const browser = await browserType.launch({ headless: true });
    onTestFinished(() => browser.close());
    const context = await browser.newContext();
    const page = await context.newPage();
    const open = pathToFileURL(launchFile(root)).href;

    await page.goto(`${open}#sam`, { waitUntil: "domcontentloaded", timeout: 10_000 });
    await page.waitForURL(`${origin}/#/assistant`, { timeout: 10_000 });
    const viewer = page.frameLocator("#viewContent iframe[title='Sam']");
    await viewer.getByRole("textbox", { name: "Message Sam" }).waitFor({ state: "visible", timeout: 10_000 });

    // Both destinations must work in fresh browser contexts.
    const freshContext = await browser.newContext();
    const other = await freshContext.newPage();
    await other.goto(`${open}#needs-you`, { waitUntil: "domcontentloaded", timeout: 10_000 });
    await other.waitForURL(`${origin}/#/home`, { timeout: 10_000 });
    await other.getByRole("heading", { name: /^Needs you/ }).waitFor({ state: "visible", timeout: 10_000 });
    await other.getByRole("button", { name: /Review deliverable: Synthetic menu review/ }).waitFor({ state: "visible", timeout: 10_000 });
  });

  browserTest(`${name} opens the private launch file and reuses an authenticated session`, async () => {
    const root = await mkdtemp(join(tmpdir(), "menu-browser-"));
    onTestFinished(() => rmRoot(root));
    await ensureHarnessRepository(root);
    const access = dashboardAccess(root);
    let server = await startListening(access.protect(createServer({ root, testMode: true })), 0, "127.0.0.1");
    const stopServer = () => new Promise<void>(resolve => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
    onTestFinished(stopServer);
    const port = (server.address() as AddressInfo).port;
    await access.initialize(port);
    const browser = await browserType.launch({ headless: true });
    onTestFinished(() => browser.close());
    const context = await browser.newContext();
    const page = await context.newPage();
    const open = pathToFileURL(launchFile(root)).href;
    const origin = `http://127.0.0.1:${port}`;

    const firstLogin = page.waitForResponse(response => response.url() === `${origin}/auth/session`, { timeout: 10_000 });
    await page.goto(`${open}#sam`, { waitUntil: "domcontentloaded", timeout: 10_000 });
    expect((await firstLogin).status()).toBe(200);
    await page.waitForURL(`${origin}/#/assistant?menu=1`, { waitUntil: "domcontentloaded", timeout: 10_000 });
    expect(await page.evaluate(async () => (await fetch("/api/state/shell")).status)).toBe(200);
    const first = (await context.cookies(`${origin}/api`)).find(cookie => cookie.name === `mc_${port}`)?.value;
    expect(first).toBeTruthy();

    const other = await context.newPage();
    const secondLogin = other.waitForResponse(response => response.url() === `${origin}/auth/session`, { timeout: 10_000 });
    await other.goto(`${open}#needs-you`, { waitUntil: "domcontentloaded", timeout: 10_000 });
    expect((await secondLogin).status()).toBe(200);
    await other.waitForURL(`${origin}/#/home`, { waitUntil: "domcontentloaded", timeout: 10_000 });
    expect(await other.evaluate(async () => (await fetch("/api/state/shell")).status)).toBe(200);
    const second = (await context.cookies(`${origin}/api`)).find(cookie => cookie.name === `mc_${port}`)?.value;
    expect(await page.evaluate(async () => (await fetch("/api/state/shell")).status)).toBe(200);

    const freshContext = await browser.newContext();
    const freshPage = await freshContext.newPage();
    const freshLogin = freshPage.waitForResponse(response => response.url() === `${origin}/auth/session`, { timeout: 10_000 });
    await freshPage.goto(`${open}#needs-you`, { waitUntil: "domcontentloaded", timeout: 10_000 });
    expect((await freshLogin).status()).toBe(200);
    await freshPage.waitForURL(`${origin}/#/home`, { waitUntil: "domcontentloaded", timeout: 10_000 });
    expect(await freshPage.evaluate(async () => (await fetch("/api/state/shell")).status)).toBe(200);
    expect((await freshContext.cookies(`${origin}/api`)).find(cookie => cookie.name === `mc_${port}`)?.value === first).toBe(false);
    expect(second === first).toBe(true);

    await context.clearCookies({ name: `mc_${port}` });
    await context.addCookies([{ name: `mc_${port}`, value: "invalid-session", domain: "127.0.0.1", path: "/api" }]);
    expect(await page.evaluate(async () => (await fetch("/api/state/shell")).status)).toBe(401);
    const recoveryLogin = page.waitForResponse(response => response.url() === `${origin}/auth/session`, { timeout: 10_000 });
    await page.goto(`${open}#sam`, { waitUntil: "domcontentloaded", timeout: 10_000 });
    expect((await recoveryLogin).status()).toBe(200);
    await page.waitForURL(`${origin}/#/assistant?menu=1`, { waitUntil: "domcontentloaded", timeout: 10_000 });
    expect(await page.evaluate(async () => (await fetch("/api/state/shell")).status)).toBe(200);
    expect(await other.evaluate(async () => (await fetch("/api/state/shell")).status)).toBe(200);
    await page.waitForURL(`${origin}/#/settings?section=assistant`, { timeout: 10_000 });
    expect(other.url()).toBe(`${origin}/#/home`);

    // Hold both submissions until both pages have loaded the same launch code.
    const concurrent = await Promise.all([context.newPage(), context.newPage()]);
    let arrived = 0;
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    for (const tab of concurrent) {
      await tab.route(`${origin}/auth/session`, async route => {
        if (++arrived === 2) release();
        await barrier;
        await route.continue();
      });
    }
    const responses = concurrent.map(tab => tab.waitForResponse(response => response.url() === `${origin}/auth/session`));
    await Promise.all(concurrent.map(tab => tab.goto(`${open}#needs-you`, { waitUntil: "domcontentloaded" })));
    const statuses = await Promise.all(responses.map(async response => (await response).status()));
    expect([...statuses].sort()).toEqual([200, 403]);
    const refused = concurrent[statuses.indexOf(403)]!;
    await refused.unrouteAll();
    expect(await refused.locator("body").textContent()).toContain("Reopen Mission Control to sign in.");
    const retry = refused.waitForResponse(response => response.url() === `${origin}/auth/session`);
    await refused.goto(`${open}#needs-you`, { waitUntil: "domcontentloaded" });
    expect((await retry).status()).toBe(200);
    await refused.waitForURL(`${origin}/#/home`, { timeout: 10_000 });
    expect(await refused.evaluate(async () => (await fetch("/api/state/shell")).status)).toBe(200);

    // A real restart invalidates in-memory sessions and replaces the private launch document.
    await stopServer();
    const restartedAccess = dashboardAccess(root);
    server = await startListening(restartedAccess.protect(createServer({ root, testMode: true })), port, "127.0.0.1");
    await restartedAccess.initialize(port);
    expect(await page.evaluate(async () => (await fetch("/api/state/shell")).status)).toBe(401);
    const restartLogin = page.waitForResponse(response => response.url() === `${origin}/auth/session`);
    await page.goto(`${open}#needs-you`, { waitUntil: "domcontentloaded" });
    expect((await restartLogin).status()).toBe(200);
    await page.waitForURL(`${origin}/#/home`, { timeout: 10_000 });
    expect(await page.evaluate(async () => (await fetch("/api/state/shell")).status)).toBe(200);

    const token = await readFile(join(root, "data", "auth", "token"), "utf8");
    const visited: string[] = [];
    for (let i = 0; i < 10; i++) {
      visited.push(page.url());
      if (!await page.goBack({ waitUntil: "domcontentloaded", timeout: 10_000 })) break;
    }
    expect(visited.some(url => url.includes(token))).toBe(false);
    expect(visited.every(url => !/[?&](?:code|proof|token)=/i.test(url))).toBe(true);
  });
}
