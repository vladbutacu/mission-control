import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { createDriveAccess } from "../src/assistant/personal/drive-access.ts";
import { openPersonalStore, type PersonalStore } from "../src/assistant/personal/store.ts";
import type { GoogleConnectors } from "../src/connectors/google/index.ts";
import { beginGoogle } from "../src/connectors/google/oauth.ts";
import { parseDriveFile, readDriveDocument } from "../src/connectors/google/drive.ts";
import { startDrivePicker } from "../src/connectors/google/drive-picker.ts";

const source = {
  id: "file-a",
  name: "Project brief",
  mimeType: "application/vnd.google-apps.document",
  modifiedTime: "2026-12-29T10:00:00.000Z",
  version: "7",
  webViewLink: "https://docs.google.com/document/d/file-a/edit",
};

const signal = new AbortController().signal;
let root = "";
let stateRoot = "";
let state: PersonalStore | undefined;
let services: ReturnType<typeof createDriveAccess>[] = [];

afterEach(async () => {
  services.forEach(service => service.close());
  services = [];
  state?.close();
  state = undefined;
  if (root) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  if (stateRoot) await rm(stateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  root = "";
  stateRoot = "";
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function setup() {
  vi.stubEnv("HARNESS_GOOGLE_PICKER_API_KEY", "fixture-picker-key");
  vi.stubEnv("HARNESS_GOOGLE_PROJECT_NUMBER", "12345");
  root = await mkdtemp(path.join(tmpdir(), "mc-drive-test-"));
  stateRoot = await mkdtemp(path.join(tmpdir(), "mc-drive-private-"));
  await ensureHarnessRepository(root);
  state = await openPersonalStore(stateRoot, undefined, "fixture-owner");
  const rows = new Map<string, Record<string, unknown>>([
    ["file-a", { ...source, id: "file-a" }],
    ["file-b", { ...source, id: "file-b", webViewLink: "https://docs.google.com/document/d/file-b/edit" }],
  ]);
  const project = { binding: "project-binding-1" };
  let afterExport = () => {};
  const contents = new Map([["file-a", "Alpha private requirement. Shared contract section."], ["file-b", "Beta private design notes."]]);
  const google = { driveAccess: vi.fn(async () => ({ id: "drive-grant-1", email: "operator@example.test", token: () => "fixture-token",
    file: vi.fn(async (id: string) => {
      const row = rows.get(id);
      if (!row) throw Object.assign(Error("Google rejected request"), { rejected: true });
      return Response.json(row);
    }),
    export: vi.fn(async (id: string) => {
      const text = contents.get(id);
      if (!text) throw Object.assign(Error("Google rejected request"), { rejected: true });
      afterExport();
      return new Response(text, { headers: { "content-type": "text/plain" } });
    }) })),
    driveDisconnect: vi.fn(async () => {}), driveConnect: vi.fn(async () => ({ id: "pending", url: "http://example.test" })),
    pending: vi.fn(() => ({ status: "connected" as const })), cancel: vi.fn() } as unknown as GoogleConnectors;
  const session = {};
  const service = createDriveAccess({ root, owner: "fixture-owner", destination: "local model", google, state,
    projects: async () => [{ ref: "project-read", name: "Reader", binding: project.binding }] });
  services.push(service);
  return { service, google, rows, contents, session, project, afterExport: (callback: () => void) => { afterExport = callback; } };
}

async function select(service: ReturnType<typeof createDriveAccess>, session: object, ids: string[]) {
  const settings = await service.settings();
  const picker = await service.command(session, { action: "picker", revision: settings.revision }, () => true);
  const ref = picker.settings!.picker!;
  const origin = new URL(ref.url).origin;
  await fetch(ref.url);
  const posted = await fetch(`${origin}/selection`, { method: "POST", headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ nonce: ref.nonce, ids }) });
  expect(posted.status).toBe(204);
  const pending = await service.command(session, { action: "selection", revision: picker.settings!.revision, nonce: ref.nonce }, () => true);
  expect(pending.settings?.pendingDocuments).toBeDefined();
  const staged = pending.settings!.pendingDocuments!.map(row => row.id);
  return service.command(session, { action: "include", revision: pending.settings!.revision, ids: staged }, () => true);
}

describe("selected Google Drive documents", () => {
  it("keeps same-named documents distinct by provider ID", () => {
    const first = parseDriveFile(source);
    const second = parseDriveFile({ ...source, id: "file-b", webViewLink: "https://docs.google.com/document/d/file-b/edit" });
    expect(first).toMatchObject({ id: "file-a", title: "Project brief" });
    expect(second).toMatchObject({ id: "file-b", title: "Project brief" });
  });

  it("rejects unsupported formats and links outside Google Docs", async () => {
    const unsupported = parseDriveFile({ ...source, mimeType: "application/pdf" });
    await expect(readDriveDocument(unsupported, async () => new Response(), signal)).rejects.toThrow();
    expect(() => parseDriveFile({ ...source, webViewLink: "https://example.test/doc" })).toThrow();
  });

  it("returns only bounded inert document text and marks truncation", async () => {
    const doc = parseDriveFile(source);
    const request = async (url: URL) => {
      expect(url.pathname).toBe("/drive/v3/files/file-a/export");
      return new Response("x".repeat(32), { headers: { "content-type": "text/plain" } });
    };
    await expect(readDriveDocument(doc, request, signal, 16)).resolves.toMatchObject({
      text: "x".repeat(16), partial: true,
    });
  });

  it("keeps Picker on a one-shot isolated origin and accepts only its own selection POST", async () => {
    const picker = await startDrivePicker({ token: "fake-access", apiKey: "fake-key", appId: "12345" });
    try {
      const page = await fetch(picker.url);
      const html = await page.text();
      expect(page.headers.get("content-security-policy")).toContain("connect-src 'self'");
      expect(html).toContain("https://apis.google.com/js/api.js");
      expect(html).not.toContain("dashboard");
      const base = new URL(picker.url).origin;
      const denied = await fetch(`${base}/selection`, { method: "POST", headers: { "content-type": "application/json", origin: "https://sam.invalid" },
        body: JSON.stringify({ nonce: picker.nonce, ids: ["file-a"] }) });
      expect(denied.status).toBe(404);
      const accepted = await fetch(`${base}/selection`, { method: "POST", headers: { "content-type": "application/json", origin: base },
        body: JSON.stringify({ nonce: picker.nonce, ids: ["file-a"] }) });
      expect(accepted.status).toBe(204);
      expect(picker.selection()).toEqual(["file-a"]);
      expect(picker.selection()).toBeUndefined();
      expect((await fetch(picker.url)).status).toBe(404);
    } finally { picker.close(); }
  });

  it("requests only the separate file-level Drive grant and fences its API origin and methods", async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ access_token: "fixture-token", refresh_token: "fixture-refresh", expires_in: 3600,
        token_type: "Bearer", scope: "openid email https://www.googleapis.com/auth/drive.file" }))
      .mockResolvedValueOnce(Response.json({ sub: "user-1", email: "operator@example.test", email_verified: true }))
      .mockResolvedValueOnce(Response.json({ id: "file-a" }));
    vi.stubGlobal("fetch", fetcher);
    const login = beginGoogle({ clientId: "desktop" }, { gmail: false, calendar: false, drive: true }, "http://127.0.0.1/callback");
    const scopes = new URL(login.url).searchParams.get("scope")!.split(" ");
    expect(scopes).toContain("https://www.googleapis.com/auth/drive.file");
    expect(scopes).not.toContain("https://www.googleapis.com/auth/gmail.readonly");
    const grant = await login.exchange("code", signal);
    await expect(grant.driveRequest(new URL("https://www.googleapis.com/drive/v3/files/file-a"), signal)).resolves.toBeTruthy();
    await expect(grant.driveRequest(new URL("https://example.test/drive/v3/files/file-a"), signal)).rejects.toThrow();
    await expect(grant.driveRequest(new URL("https://www.googleapis.com/drive/v3/files/file-a"), signal, { method: "DELETE" })).rejects.toThrow();
  });

  it("keeps selected documents private, distinguishes same names, and never reads an unselected ID", async () => {
    vi.stubEnv("HARNESS_GOOGLE_PICKER_API_KEY", "fixture-picker-key");
    vi.stubEnv("HARNESS_GOOGLE_PROJECT_NUMBER", "12345");
    const { service, google, session } = await setup();
    const result = await select(service, session, ["file-a", "file-b"]);
    expect(result.settings?.documents.map(row => [row.id, row.title])).toEqual([
      ["file-a", "Project brief"], ["file-b", "Project brief"],
    ]);
    const [reader] = await service.tools(signal);
    await expect(reader!.execute({ id: "file-a" }, signal)).resolves.toMatchObject({ state: "complete", text: expect.stringContaining("Alpha") });
    await expect(reader!.execute({ id: "unselected" }, signal)).resolves.toMatchObject({ state: "unavailable" });
    expect(google.driveAccess).toHaveBeenCalled();
  });

  it("rechecks consumed documents after restart and suppresses changed or revoked excerpts", async () => {
    const { service, google, rows, session } = await setup();
    await select(service, session, ["file-a"]);
    const [reader] = await service.tools(signal);
    await reader!.execute({ id: "file-a" }, signal);
    const priorScope = service.scope();
    service.close();
    const restarted = createDriveAccess({ root, owner: "fixture-owner", destination: "local model", google, state: state! });
    services.push(restarted);
    rows.set("file-a", { ...source, version: "8" });
    await expect(restarted.validate(signal)).rejects.toThrow();
    expect(restarted.scope()).not.toBe(priorScope);
    expect((await restarted.settings()).documents[0]?.state).toBe("changed");
  });

  it("shares only a reviewed excerpt with an authorized project and removes it on revision change", async () => {
    vi.stubEnv("HARNESS_GOOGLE_PICKER_API_KEY", "fixture-picker-key");
    vi.stubEnv("HARNESS_GOOGLE_PROJECT_NUMBER", "12345");
    const { service, session, rows } = await setup();
    await select(service, session, ["file-a"]);
    const settings = await service.settings();
    await service.command(session, { action: "share", revision: settings.revision, id: "file-a", project: "project-read",
      excerpt: "Shared contract section." }, () => true);
    await expect(service.shared("project-other")).resolves.toEqual([]);
    await expect(service.shared("project-read")).resolves.toMatchObject([{ fileId: "file-a", project: "project-read", excerpt: "Shared contract section." }]);
    rows.set("file-a", { ...source, version: "8" });
    await expect(service.shared("project-read")).resolves.toEqual([]);
    expect((await service.settings()).documents[0]?.state).toBe("changed");
  });

  it("revokes prior project sharing when the project identity is replaced", async () => {
    const { service, session, project } = await setup();
    await select(service, session, ["file-a"]);
    const settings = await service.settings();
    await service.command(session, { action: "share", revision: settings.revision, id: "file-a", project: "project-read",
      excerpt: "Shared contract section." }, () => true);
    expect(await service.shared("project-read")).toHaveLength(1);
    project.binding = "replacement-project-binding";
    await expect(service.shared("project-read")).resolves.toEqual([]);
  });

  it("rotates history scope after remove and re-add of an unchanged revision", async () => {
    const { service, session } = await setup();
    await select(service, session, ["file-a"]);
    const prior = service.scope();
    const settings = await service.settings();
    await service.command(session, { action: "remove", revision: settings.revision, id: "file-a" }, () => true);
    await select(service, session, ["file-a"]);
    expect(service.scope()).not.toBe(prior);
  });

  it("suppresses a document edited while export is in flight", async () => {
    const { service, session, rows, afterExport } = await setup();
    await select(service, session, ["file-a"]);
    const [reader] = await service.tools(signal);
    afterExport(() => { rows.set("file-a", { ...source, version: "9" }); });
    await expect(reader!.execute({ id: "file-a" }, signal)).resolves.toMatchObject({ state: "unavailable" });
    expect((await service.settings()).documents[0]?.state).toBe("changed");
  });

  it("drops consumed access after Google revokes a selected document", async () => {
    const { service, session, rows } = await setup();
    await select(service, session, ["file-a"]);
    const [reader] = await service.tools(signal);
    await reader!.execute({ id: "file-a" }, signal);
    rows.delete("file-a");
    await expect(service.validate(signal)).rejects.toThrow();
    expect((await service.settings()).documents[0]?.state).toBe("unavailable");
  });

  it("keeps reviewed shares through temporary provider failure and restores them after recovery", async () => {
    const { service, session, rows, google } = await setup();
    await select(service, session, ["file-a"]);
    const settings = await service.settings();
    await service.command(session, { action: "share", revision: settings.revision, id: "file-a", project: "project-read",
      excerpt: "Shared contract section." }, () => true);
    const access = await google.driveAccess();
    if (!access) throw Error("Drive fixture unavailable");
    const originalAccess = google.driveAccess;
    google.driveAccess = vi.fn(async () => access) as typeof google.driveAccess;
    const original = access.file;
    access.file = vi.fn(async () => { throw Error("Google unavailable"); });
    await expect(service.shared("project-read")).resolves.toEqual([]);
    expect(service.unavailable()).toBe(true);
    expect((await service.settings()).error).toContain("temporarily unavailable");
    access.file = original;
    google.driveAccess = originalAccess;
    rows.set("file-a", { ...source });
    await expect(service.validate(signal)).resolves.toBeUndefined();
    expect(service.unavailable()).toBe(false);
    await expect(service.shared("project-read")).resolves.toMatchObject([{ fileId: "file-a", excerpt: "Shared contract section." }]);
  });
});
