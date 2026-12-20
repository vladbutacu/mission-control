import { permissionChange } from "./google.ts";
import { randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Change, Source } from "./lifecycle.ts";
import { identity } from "./memory/keys.ts";
import type { startAdvisoryService } from "./supervisor.ts";

type Controls = Pick<Awaited<ReturnType<typeof startAdvisoryService>>, "sources" | "changeSource">;
export type Action = Exclude<Change["action"], "finish">;
export type SourceRow = Pick<Source, "state" | "cleanupBlocked" | "google"> & { ref: string; label: string };
export type Preview = { review: string; effect: string; expiresAt: number };
export type ReviewSession = {
  refs?: Map<string, Source>;
  preview?: Preview & { change: Change };
};

const effects = {
  gmail: "Allow read-only access to simulated Gmail. Calendar access stays unchanged.",
  primary: "Read only the simulated primary calendar. This replaces any previous calendar selection.",
  family: "Read only the simulated family calendar. This replaces any previous calendar selection.",
  revoke: "Revoke simulated Gmail and Calendar access and clear the messages, events and suggestions synced to this device. The originals stay in Google.",
  pause: "Stop local checks and discard unfinished work. Saved data stays on this device.",
  resume: "Check saved evidence and outstanding reviews before restarting local checks.",
  disconnect: "Stop checks and lock this account’s local data. You can remove it later. No provider settings change.",
  purge: "Permanently remove this account’s local evidence, history and scheduled reviews. This cannot be undone. Other accounts and provider data stay unchanged.",
};

function code() {
  return randomBytes(24).toString("base64url");
}

function same(a: Source, b: Source) {
  return identity(a.scope) === identity(b.scope) && a.epoch === b.epoch && a.state === b.state &&
    a.cleanupBlocked === b.cleanupBlocked;
}

export function projectSources(session: ReviewSession, sources: Source[]): SourceRow[] {
  const prior = [...session.refs ?? []];
  const refs = new Map<string, Source>();
  session.refs = refs;
  return sources.map((source, i) => {
    const ref = prior.find(([, row]) => same(source, row))?.[0] ?? code();
    refs.set(ref, source);
    const label = source.state === "removed" ? "Removed account" : source.scope.account;
    return { ref, label: (i + 1) + " · " + label, state: source.state, ...(source.google && { google: source.google }),
      ...(source.cleanupBlocked && { cleanupBlocked: true as const }) };
  });
}

function allowed({ state, google }: Source, action: Action) {
  if (state === "active" && google && permissionChange(google, action)) return true;
  if (state === "active") return action === "pause" || action === "disconnect";
  if (state === "paused") return action === "resume" || action === "disconnect";
  return state === "disconnected" && action === "purge";
}

export async function sourceControl(service: Controls, session: ReviewSession, request: IncomingMessage,
  valid: () => boolean, finish: (status: number, data?: unknown) => void) {
  const header = (name: string) => {
    const fields = request.headersDistinct[name];
    return fields?.length === 1 ? fields[0] : undefined;
  };
  if (request.url === "/v1/sources/preview") {
    const ref = header("x-source");
    const action = header("x-action") as Action;
    if (!ref || !action || !Object.hasOwn(effects, action) || request.headers["x-review"]) return finish(422);
    const row = session.refs?.get(ref);
    if (!row || !allowed(row, action)) return finish(403);
    const sources = await service.sources();
    if (!valid() || !sources.some(current => same(current, row))) return finish(409);
    const preview = { review: code(), effect: effects[action], expiresAt: Date.now() + 30000 };
    session.preview = { ...preview, change: { scope: row.scope, epoch: row.epoch, action } };
    return finish(200, preview);
  }
  if (request.headers["x-source"] || request.headers["x-action"]) return finish(422);
  const preview = session.preview;
  if (!preview || preview.review !== header("x-review")) return finish(409);
  delete session.preview;
  if (request.url === "/v1/sources/cancel") return finish(204);
  const fresh = () => valid() && Date.now() < preview.expiresAt;
  if (!fresh()) return finish(409);
  const result = await service.changeSource(preview.change, fresh).catch(error => {
    if (!fresh()) return null;
    throw error;
  });
  if (!result) {
    if (!fresh()) return finish(409);
    const current = (await service.sources()).find(row => identity(row.scope) === identity(preview.change.scope));
    return finish(current?.epoch === preview.change.epoch ? 503 : 409);
  }
  if (result.state === "deleting") {
    const removed = await service.changeSource({ scope: result.scope, epoch: result.epoch, action: "finish" });
    if (!removed) return finish(503);
  }
  return finish(204);
}
