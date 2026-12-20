import { chmod, mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { createGoogleConnectors } from "../src/connectors/google/index.ts";
import { MemoryConnectorVault } from "../src/connectors/vault/memory.ts";
import request from "supertest";
import { createServer } from "../src/server/app.ts";
import { providerOwner } from "../src/assistant/personal/channel.ts";
import * as runtime from "../src/assistant/personal/start.ts";
import { openAssistantSettings } from "../src/assistant/personal/settings.ts";

const endpoint = { source: "endpoint", api: "openai-completions", model: "acorn", baseUrl: "https://example.invalid/v1", timeZone: "UTC" } as const;

it("preserves the provider identifier used by existing encrypted records across upgrades", () => {
  const profile = { ...endpoint, name: "Synthetic", apiKey: "synthetic-token" };
  const id = providerOwner(profile);
  expect(id).toBe("e6ab1e2427fefc5e23277df1a9e2ec44ac07e052c5b789e55b54b5d4ccea38c9");
  expect(providerOwner({ ...profile, apiKey: "another-token" })).not.toBe(id);
});

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "sam-settings-"));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  const root = join(home, "state");
  await ensureHarnessRepository(root);
  const google = createGoogleConnectors(root, new MemoryConnectorVault());
  onTestFinished(() => google.close());
  async function open(path?: string) {
    const settings = await openAssistantSettings(root, google, path, home, {});
    settings.pairDashboard("http://127.0.0.1:8123");
    onTestFinished(() => settings.stop());
    return settings;
  }
  return { home, root, open, google };
}

it("starts unconfigured and persists only a reviewed provider in private storage", async () => {
  const { open, home } = await fixture();
  const settings = await open();
  const { revision, current } = await settings.read();
  expect(current).toBeUndefined();
  expect(await readdir(home)).not.toContain(".local");
  const review = await settings.preview({ ...endpoint, revision, apiKey: "synthetic-token" });
  expect(review.changed).toBe(true);
  expect(JSON.stringify(review)).not.toContain("synthetic-token");
  expect(settings.origin).toBeUndefined();
  const saved = await settings.apply({ review: review.review });
  expect(saved.current).toMatchObject({ ...endpoint, credential: true });
  expect(JSON.stringify(saved)).not.toContain("synthetic-token");
  expect(settings.origin).toMatch(/^http:\/\/\[::1\]:/);
  await expect(settings.apply({ review: review.review })).rejects.toThrow();
  await settings.stop();
  expect((await (await open()).read()).current).toEqual(saved.current);
});

it("retains the original viewer and saved credential when replacement activation rejects asynchronously", async () => {
  const { open } = await fixture();
  const settings = await open();
  const initial = await settings.preview({ ...endpoint, revision: (await settings.read()).revision, apiKey: "original" });
  const saved = await settings.apply({ review: initial.review });
  const previous = settings.origin;
  const replacement = await settings.preview({ ...endpoint, model: "replacement", revision: saved.revision });
  const prepare = runtime.prepareSam;
  const close = vi.fn();
  const spy = vi.spyOn(runtime, "prepareSam").mockImplementationOnce(async (...args) => {
    const sam = await prepare(...args);
    return { ...sam, async activate() { await Promise.resolve(); throw Error("Failed activation"); },
      async stop() { await sam.stop(); close(); } };
  });
  onTestFinished(() => { spy.mockRestore(); });
  await expect(settings.apply({ review: replacement.review })).rejects.toThrow();
  expect(close).toHaveBeenCalledOnce();
  expect(settings.origin).toBe(previous);
  expect(await settings.read()).toEqual(saved);
  const pairing = await fetch(previous + "/v1/dashboard");
  expect(pairing.status).toBe(200);
  expect(await pairing.json()).toEqual({ origin: "http://127.0.0.1:8123" });
  await settings.stop();
  expect((await (await open()).read()).current).toEqual(saved.current);
});

it("resolves Pi and trusted startup credentials without copying them to another endpoint", async () => {
  const { open, home } = await fixture();
  const pi = join(home, ".pi", "agent");
  await mkdir(pi, { recursive: true });
  const provider = { baseUrl: endpoint.baseUrl, api: endpoint.api, models: [{ id: endpoint.model }] };
  await writeFile(join(pi, "models.json"), JSON.stringify({ providers: {
    chosen: provider, invalid: { ...provider, baseUrl: "https://private:token@example.invalid" },
  } }));
  await writeFile(join(pi, "auth.json"), JSON.stringify({ chosen: { type: "api_key", key: "pi-secret" } }));
  const path = join(home, "startup.json");
  await writeFile(path, JSON.stringify({ dataDirectory: "private", inference: { piProvider: "chosen", model: endpoint.model } }));
  const settings = await open(path);
  const state = await settings.read();
  expect(state.current).toMatchObject({ source: "pi", piProvider: "chosen", credential: true });
  expect(state.configured?.source).toBe("configured");
  expect(state.profiles).toEqual([{ piProvider: "chosen", api: endpoint.api, baseUrl: endpoint.baseUrl, model: endpoint.model }]);
  expect(JSON.stringify(state)).not.toMatch(/pi-secret|private|token/);
  const revision = state.revision;
  await expect(settings.preview({ ...endpoint, source: "pi", piProvider: "chosen", baseUrl: "https://wrong.invalid", revision })).rejects.toThrow();
  const same = await settings.preview({ ...endpoint, source: "pi", piProvider: "chosen", revision });
  expect(same.changed).toBe(false);
  const manual = await settings.preview({ ...endpoint, revision });
  expect(manual.next.credential).toBe(false);
  expect(manual.changed).toBe(true);
  await expect(settings.apply({ review: same.review })).rejects.toThrow();
  const changed = await settings.apply({ review: manual.review });
  const { credential: _credential, ...startup } = state.configured!;
  const restore = await settings.preview({ ...startup, revision: changed.revision });
  expect(restore.next.credential).toBe(true);
  expect((await settings.apply({ review: restore.review })).current).toEqual(state.current);
  expect(await readdir(home)).not.toContain(".local");
});

it("tests explicitly with a synthetic request and retains a custom key only for the same provider", async () => {
  const { open } = await fixture();
  const settings = await open();
  const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
    Response.json({ choices: [{ message: { role: "assistant", content: "OK" } }] }));
  onTestFinished(() => { fetcher.mockRestore(); });
  const original = { ...endpoint, revision: (await settings.read()).revision, apiKey: "test-key" };
  const reviewed = await settings.preview(original);
  const saved = await settings.apply({ review: reviewed.review });
  expect(fetcher).not.toHaveBeenCalled();
  await expect(settings.preview(original)).rejects.toThrow();
  const candidate = { ...endpoint, revision: saved.revision, apiKey: "" };
  expect(await settings.test(candidate)).toEqual({ ok: true });
  expect(fetcher).toHaveBeenCalledOnce();
  const [url, options] = fetcher.mock.calls[0]!;
  expect(url).toBe(endpoint.baseUrl + "/chat/completions");
  expect(options?.headers).toHaveProperty("Authorization", "Bearer test-key");
  const body = JSON.parse(String(options?.body));
  expect(body.messages.map((item: { role: string }) => item.role)).toEqual(["system", "user"]);
  expect(body.tools).toBeUndefined();
  expect(options?.body).not.toContain("test-key");
  for (const patch of [{ clearKey: true }, { model: "different" }, { name: "Changed" },
    { baseUrl: "https://elsewhere.invalid" }, { api: "openai-responses" }]) {
    const preview = await settings.preview({ ...candidate, ...patch });
    expect(preview.next.credential).toBe(false);
    expect(preview.changed).toBe(true);
  }
  fetcher.mockResolvedValueOnce(new Response("", { status: 401 }));
  await expect(settings.test(candidate)).rejects.toThrow();
  expect(await settings.read()).toEqual(saved);
});

it("guards the dashboard API, redacts errors and publishes the new origin only after apply", async () => {
  const { open, root } = await fixture();
  const sam = await open();
  const api = request(createServer({ root, sam, testMode: true }));
  const path = "/api/assistant/settings";
  const headers = { Host: "127.0.0.1:8123", Origin: "http://127.0.0.1:8123" };
  const read = await api.get(path).set(headers).expect(200).expect("Cache-Control", "no-store");
  const input = { ...endpoint, revision: read.body.revision, apiKey: "canary" };
  const post = (action: string) => api.post(path + "/" + action).set(headers);
  await post("test").set("Origin", "http://localhost:9000").send(input).expect(403);
  await post("preview").set({ Host: "localhost:8123", Origin: "http://localhost:8123" }).send(input).expect(403);
  const malformed = await post("preview").type("json").send('{"apiKey":"canary"').expect(400);
  expect(malformed.text).not.toContain("canary");
  for (const patch of [{ apiKeyEnv: "SECRET" }, { apiKeyFile: "/secret" }, { timeZone: "bad-zone" },
    { maxTokens: 0 }, { api: "custom" }, { baseUrl: "https://user:canary@example.invalid" },
    { baseUrl: "http://remote.invalid" }, { baseUrl: "https://remote.invalid/?key=canary" }, { baseUrl: "https://remote.invalid/#canary" }]) {
    const rejected = await post("preview").send({ ...input, ...patch }).expect(400);
    expect(rejected.text).not.toContain("canary");
  }
  const review = await post("preview").send(input).expect(200);
  expect(review.text).not.toContain("canary");
  expect(sam.origin).toBeUndefined();
  const result = await post("apply").send({ review: review.body.review }).expect(200);
  expect(result.text).not.toContain("canary");
  const shell = await api.get("/api/state/shell").set(headers).expect(200);
  expect(shell.headers["x-sam-viewer-origin"]).toBe(sam.origin);
  expect(shell.text).not.toMatch(/canary|example\.invalid/);
});

it("switches the Google owner only after an accepted save and restores the trusted startup profile", async () => {
  const { open, home, google } = await fixture();
  const attach = vi.spyOn(google, "attach");
  const path = join(home, "startup.json");
  const { model, api, baseUrl } = endpoint;
  await writeFile(join(home, "key"), "startup-key");
  await writeFile(path, JSON.stringify({ dataDirectory: "private", inference: { model, api, baseUrl, apiKeyFile: "key" } }));
  const settings = await open(path);
  const original = await settings.read();
  const owner = attach.mock.calls[0]![0].owner;
  const replacement = await settings.preview({ ...endpoint, apiKey: "changed-key", revision: original.revision });
  expect(replacement.changed).toBe(true);
  const saved = await settings.apply({ review: replacement.review });
  expect(attach.mock.calls[1]![0].owner).not.toBe(owner);
  expect((await google.settings()).sam?.model).toBe(endpoint.model);
  const before = settings.origin;
  const { credential: _credential, ...startup } = original.configured!;
  const restore = { ...startup, revision: saved.revision };
  const failed = await settings.preview(restore);
  const folder = join(home, "private", "settings");
  await chmod(folder, 0o755);
  await expect(settings.apply({ review: failed.review })).rejects.toThrow();
  expect(attach).toHaveBeenCalledTimes(2);
  expect(settings.origin).toBe(before);
  expect(await settings.read()).toEqual(saved);
  await chmod(folder, 0o700);
  const retry = await settings.preview(restore);
  await settings.apply({ review: retry.review });
  expect(attach.mock.calls[2]![0].owner).toBe(owner);
  expect((await google.settings()).sam?.model).toBe(endpoint.model);
  await settings.stop();
  expect((await (await open(path)).read()).current).toEqual(original.current);
});

async function piFixture() {
  const { home, ...rest } = await fixture();
  const agent = join(home, ".pi", "agent");
  await mkdir(agent, { recursive: true });
  const models = (baseUrl?: string) => writeFile(join(agent, "models.json"), JSON.stringify({
    providers: baseUrl ? { chosen: { baseUrl, api: endpoint.api, models: [{ id: endpoint.model }] } } : {},
  }));
  const key = (key: string) => writeFile(join(agent, "auth.json"), JSON.stringify({ chosen: { type: "api_key", key } }));
  await models(endpoint.baseUrl);
  await key("before");
  const path = join(home, "startup.json");
  const startup = (inference: object) => writeFile(path, JSON.stringify({ inference, dataDirectory: "private", timeZone: "UTC" }));
  return { ...rest, home, models, key, path, startup, pi: { ...endpoint, source: "pi", piProvider: "chosen" } };
}

it.each([undefined, "https://changed.invalid"])("keeps a missing or moved Pi selection offline without startup fallback (%s)", async url => {
  const { open, models, pi, path, startup, google } = await piFixture();
  await startup({ model: "alternate", api: endpoint.api, baseUrl: endpoint.baseUrl });
  const settings = await open(path);
  const review = await settings.preview({ ...pi, revision: (await settings.read()).revision });
  await settings.apply({ review: review.review });
  await settings.stop();
  await models(url);
  const recovery = await open(path);
  const state = await recovery.read();
  expect(state.unavailable).toBe("provider");
  expect(state.current).toBeUndefined();
  expect(recovery.origin).toBeUndefined();
  expect((await google.settings()).sam).toBeUndefined();
  expect(state.configured?.model).toBe("alternate");
  const replacement = await recovery.preview({ ...endpoint, revision: state.revision });
  const applied = await recovery.apply({ review: replacement.review });
  expect(applied.unavailable).toBeUndefined();
  expect(applied.current?.source).toBe("endpoint");
  await recovery.stop();
  expect((await (await open(path)).read()).current).toEqual(applied.current);
});

it.each([false, true])("resolves a rotated Pi key and honors an explicit startup override (%s)", async override => {
  const { home, google, open, pi, path, startup, key } = await piFixture();
  await writeFile(join(home, "key"), "override");
  await startup({ piProvider: pi.piProvider, model: pi.model, ...(override && { apiKeyFile: "key" }) });
  const attach = vi.spyOn(google, "attach");
  const settings = await open(path);
  const initial = await settings.read();
  await key(override ? "!unused" : "rotated");
  const input = { ...pi, revision: initial.revision };
  const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
    Response.json({ choices: [{ message: { role: "assistant", content: "OK" } }] }));
  onTestFinished(() => { fetcher.mockRestore(); });
  await settings.test(input);
  expect(fetcher.mock.calls[0]![1]?.headers).toHaveProperty("Authorization", override ? "Bearer override" : "Bearer rotated");
  const { credential: _credential, ...configured } = initial.configured!;
  expect((await settings.preview({ ...configured, revision: initial.revision })).changed).toBe(!override);
  const preview = await settings.preview(input);
  expect(preview.changed).toBe(!override);
  await settings.apply({ review: preview.review });
  await settings.stop();
  await open(path);
  expect(attach.mock.calls[2]![0].owner).toBe(attach.mock.calls[1]![0].owner);
});

it("keeps the dashboard available but refuses to guess storage when startup configuration is invalid", async () => {
  const { open, home } = await fixture();
  const settings = await open(join(home, "missing.json"));
  const state = await settings.read();
  expect(state.unavailable).toBe("configuration");
  expect(settings.origin).toBeUndefined();
  await expect(settings.preview({ ...endpoint, revision: state.revision })).rejects.toThrow();
  expect(await readdir(home)).not.toContain(".local");
});

it("restores the saved selection if connecting Google fails after persistence", async () => {
  const { open, google } = await fixture();
  const settings = await open();
  const initial = await settings.preview({ ...endpoint, revision: (await settings.read()).revision, apiKey: "original" });
  const saved = await settings.apply({ review: initial.review });
  const original = settings.origin;
  const advanced = await settings.preview({ ...endpoint, revision: saved.revision, maxTokens: 512, reasoning: "low" });
  expect(advanced.changed).toBe(false);
  expect(advanced.next.credential).toBe(true);
  const review = await settings.preview({ ...endpoint, revision: saved.revision, model: "different" });
  vi.spyOn(google, "attach").mockImplementationOnce(() => { throw Error("Failed connection"); });
  await expect(settings.apply({ review: review.review })).rejects.toThrow();
  expect(settings.origin).toBe(original);
  expect(await settings.read()).toEqual(saved);
  expect((await google.settings()).sam?.model).toBe(endpoint.model);
  await settings.stop();
  expect((await (await open()).read()).current).toEqual(saved.current);
});

it("opens a saved endpoint with its Google client even when the startup Pi model disappears", async () => {
  const { open, home, google, models, pi, path } = await piFixture();
  const client = { client_id: "desktop", client_secret: "test-secret" };
  await writeFile(join(home, "client.json"), JSON.stringify({ installed: client }));
  await writeFile(path, JSON.stringify({ inference: { piProvider: pi.piProvider, model: pi.model },
    dataDirectory: "private", google: { clientFile: "client.json" } }));
  const settings = await open(path);
  const review = await settings.preview({ ...endpoint, model: "custom", revision: (await settings.read()).revision });
  const saved = await settings.apply({ review: review.review });
  await settings.stop();
  await models();
  const restored = await open(path);
  expect((await restored.read()).current).toEqual(saved.current);
  expect((await restored.read()).configured).toBeUndefined();
  expect((await google.settings()).configured).toBe(true);
  expect(restored.origin).toBeDefined();
});

it("uses the saved Pi time zone and limits even when the startup defaults become invalid", async () => {
  const { open, home, path, startup, pi } = await piFixture();
  const inference = { piProvider: pi.piProvider, model: pi.model, apiKeyFile: "key" };
  await writeFile(join(home, "key"), "override");
  await startup(inference);
  const settings = await open(path);
  const review = await settings.preview({ ...pi, maxTokens: 512, timeZone: "Europe/Rome", revision: (await settings.read()).revision });
  const saved = await settings.apply({ review: review.review });
  await settings.stop();
  await writeFile(path, JSON.stringify({
    dataDirectory: "private", timeZone: "invalid", inference: { ...inference, maxTokens: -1 },
  }));
  const restarted = await open(path);
  expect((await restarted.read()).current).toEqual(saved.current);
  expect(restarted.origin).toBeDefined();
  await restarted.stop();
  await startup({ ...inference, baseUrl: "https://different.invalid" });
  const ambiguous = await open(path);
  expect(ambiguous.origin).toBeUndefined();
  const { revision } = await ambiguous.read();
  await expect(ambiguous.preview({ ...pi, revision })).rejects.toThrow();
});

it.each(["pi", "configured"])("refreshes the explicit key file for %s and never falls back to Pi credentials", async source => {
  const { open, home, google, pi, path, startup } = await piFixture();
  const file = join(home, "key");
  await writeFile(file, "initial");
  await startup({ piProvider: pi.piProvider, model: pi.model, apiKeyFile: "key" });
  const attach = vi.spyOn(google, "attach");
  const settings = await open(path);
  const initial = await settings.read();
  const { credential: _credential, ...configured } = initial.configured!;
  const input = { ...configured, source, revision: initial.revision };
  const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
    Response.json({ choices: [{ message: { role: "assistant", content: "OK" } }] }));
  onTestFinished(() => { fetcher.mockRestore(); });
  await writeFile(file, "rotated");
  await settings.test(input);
  expect(fetcher.mock.calls[0]![1]?.headers).toHaveProperty("Authorization", "Bearer rotated");
  const preview = await settings.preview(input);
  expect(preview.changed).toBe(true);
  await settings.apply({ review: preview.review });
  await settings.stop();
  const restored = await open(path);
  expect(attach.mock.calls[2]![0].owner).toBe(attach.mock.calls[1]![0].owner);
  await rm(file);
  await expect(restored.preview({ ...input, revision: (await restored.read()).revision })).rejects.toThrow();
  await restored.stop();
  const offline = await open(path);
  const state = await offline.read();
  expect(state.unavailable).toBe("provider");
  expect(offline.origin).toBeUndefined();
  await expect(offline.preview({ ...pi, revision: state.revision })).rejects.toThrow();
  const replacement = await offline.preview({ ...endpoint, revision: state.revision });
  expect(replacement.next.credential).toBe(false);
});
