import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import type { GoogleConnectors } from "../../connectors/google/index.ts";
import type { AssistSettings, ProviderReview } from "../../shared/assistant-settings.ts";
import { providerOwner } from "./channel.ts";
import { loadStartup, piModels, type Startup } from "./config.ts";
import { createInference } from "./inference.ts";
import { record, resolveProfile, summary, type Profile } from "./settings-profiles.ts";
import { settingsStore } from "./settings-store.ts";
import { prepareSam } from "./start.ts";

export type AssistantSettings = Awaited<ReturnType<typeof openAssistantSettings>>;
type Runtime = Awaited<ReturnType<typeof prepareSam>>;

export async function openAssistantSettings(root: string, google?: GoogleConnectors, path?: string,
  home = homedir(), env = process.env) {
  let unavailable: AssistSettings["unavailable"];
  let startup: Startup | undefined;
  let configured: Profile | undefined;
  if (path) {
    try { startup = await loadStartup(path, env, home); }
    catch { unavailable = "configuration"; }
  }
  if (startup) {
    try {
      const config = await startup.profile();
      createInference(config.inference);
      configured = { source: "configured", config };
    } catch { unavailable = "provider"; }
  }
  const directory = startup?.directory ?? join(home, ".local", "share", "mission-control-sam");
  const storage = settingsStore(directory, root, path);
  const resolve = resolveProfile(directory, env, home, startup, configured);
  let current: Profile | undefined;
  let runtime: Runtime | undefined;
  let dashboard: string | undefined;
  let revision = randomUUID();
  let pending: { id: string; next: Profile; expires: number } | undefined;
  let changing: Promise<AssistSettings> | undefined;
  let closed = false;

  if (unavailable !== "configuration") {
    try {
      const saved = await storage.read();
      current = saved === undefined ? configured : await resolve(saved, undefined);
      if (current) {
        runtime = await prepareSam(current.config, root, google);
        await runtime.activate();
        runtime.connect();
        unavailable = undefined;
      }
    } catch {
      await runtime?.stop();
      runtime = undefined;
      current = undefined;
      unavailable = "provider";
    }
  }

  async function read(): Promise<AssistSettings> {
    const profiles = await piModels(env, home).catch(() => []);
    return { revision, profiles, ...(unavailable && { unavailable }), ...(current && { current: summary(current) }),
      ...(configured && { configured: { ...summary(configured), source: "configured" } }) };
  }

  async function candidate(input: unknown) {
    if (unavailable === "configuration") throw Error("Startup configuration unavailable");
    const initial = revision;
    const profile = await resolve(input, initial, current);
    if (closed || changing || initial !== revision) throw Error("Settings changed");
    return profile;
  }

  async function replace(next: Profile) {
    if (!dashboard) throw Error("Dashboard unavailable");
    const prepared = await prepareSam(next.config, root, google);
    const previous = runtime;
    try {
      prepared.pairDashboard(dashboard);
      await prepared.activate();
      if (closed) throw Error("Dashboard closed");
      const restore = await storage.save(next);
      try {
        previous?.detachSources();
        prepared.connect();
      } catch (error) {
        try { previous?.connect(); }
        finally { await restore(); }
        throw error;
      }
    } catch (error) {
      await prepared.stop();
      throw error;
    }
    unavailable = undefined;
    current = next;
    runtime = prepared;
    revision = randomUUID();
    await previous?.stop().catch(() => console.warn("Unable to close the previous assistant session."));
    return read();
  }

  return {
    read,
    get origin() { return runtime?.origin; },
    destinationId() { return current ? providerOwner(current.config.inference) : null; },
    destinationLabel() {
      if (!current) return null;
      const { model, baseUrl, api } = current.config.inference;
      return model + " at " + baseUrl + " (" + api + ")";
    },
    pairDashboard(origin: string) {
      runtime?.pairDashboard(origin);
      dashboard = origin;
    },
    async preview(input: unknown): Promise<ProviderReview> {
      const next = await candidate(input);
      const changed = !current || providerOwner(current.config.inference) !== providerOwner(next.config.inference);
      pending = { id: randomUUID(), next, expires: Date.now() + 120_000 };
      return { review: pending.id, changed, next: summary(next) };
    },
    async test(input: unknown) {
      const next = await candidate(input);
      await createInference(next.config.inference)({ instructions: "This is a connection test.", text: "Hello",
        turns: [], tools: [] }, AbortSignal.timeout(15_000));
      return { ok: true };
    },
    async apply(input: unknown) {
      const { review } = record(input, ["review"]);
      if (closed || changing || !pending || review !== pending.id || Date.now() >= pending.expires) throw Error("Review expired");
      const { next } = pending;
      pending = undefined;
      changing = replace(next);
      try { return await changing; }
      finally { changing = undefined; }
    },
    async stop() {
      if (closed) return;
      closed = true;
      pending = undefined;
      await changing?.catch(() => {});
      await runtime?.stop();
    },
  };
}
