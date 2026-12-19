import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { checked, cursor, manifest, request } from "./source.ts";
import type { Grant, Item, Provider, Result, Source } from "./source.ts";

type View = { stale: boolean; items: Item[] };
type Progress = View & { checkpoint?: string; through?: string; rebuild?: boolean;
  retryAt?: number; attempt: number; binding: string };
type Store = { generation: number; denied: boolean; pending: string[] | null } & Record<Provider, Progress>;

export function decisions({ gmail, calendar }: Record<Provider, View>) {
  if (gmail.stale || calendar.stale) return null;
  const conflicts = [];
  for (const mail of gmail.items) {
    if (!mail.payload) continue;
    for (const event of calendar.items) {
      if (event.payload && mail.payload.start < event.payload.end && event.payload.start < mail.payload.end)
        conflicts.push(`${mail.id}/${event.id}`);
    }
  }
  return conflicts;
}

function path(root: string, grant: Grant) {
  if (!grant || typeof grant.enrollment !== "string" ||
    Object.keys(grant).sort().join(" ") !== "enrollment generation" || !/^[a-z]{1,16}$/.test(grant.enrollment) || !Number.isSafeInteger(grant.generation) ||
    grant.generation < 1) throw Error("Invalid grant");
  return join(root, grant.enrollment + ".json");
}
function digest(state: Store) {
  return createHash("sha256").update(JSON.stringify(state)).digest("hex");
}
function read(name: string): Store {
  const { checksum, ...state } = JSON.parse(readFileSync(name, "utf8"));
  if (checksum !== digest(state) || !isDeepStrictEqual(state.pending, decisions(state))) throw Error("Invalid receipt");
  return state;
}
function save(root: string, grant: Grant, state: Store) {
  const name = path(root, grant);
  writeFileSync(name + ".tmp", JSON.stringify({ ...state, checksum: digest(state) }), { flush: true });
  renameSync(name + ".tmp", name);
}
export function load(root: string, grant: Grant): Store {
  const state = read(path(root, grant));
  if (state.generation !== grant.generation) throw Error("Expired generation");
  for (const provider of ["gmail", "calendar"] as const) {
    if (state[provider].binding !== cursor(grant, provider, "scope")) throw Error("Foreign scope");
  }
  return state;
}
export function enroll(root: string, grant: Grant) {
  const name = path(root, grant);
  if (existsSync(name) && read(name).generation >= grant.generation)
    throw Error("Expired generation");
  const empty = (provider: Provider): Progress =>
    ({ stale: true, items: [], attempt: 0, binding: cursor(grant, provider, "scope") });
  save(root, grant, { generation: grant.generation, denied: false, pending: null,
    gmail: empty("gmail"), calendar: empty("calendar") });
}

async function bounded(source: Source, input: ReturnType<typeof request>, remaining: number): Promise<Result> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(Error("Deadline")); }, remaining);
      }),
      source.read(input, controller.signal),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export type Coverage = (grant: Grant, provider: Provider, old: Progress, pages: number,
  received: Map<string, Item>, result: Extract<Result, { state: "complete" }>) => boolean;

export async function sync(covered: Coverage, root: string, grant: Grant, provider: Provider, source: Source, now = Date.now()) {
  const state = load(root, grant);
  const old = state[provider];
  if (state.denied) return "denied";
  if (old.retryAt && now < old.retryAt) return "retry";
  state.pending = null;
  old.stale = true;
  const attempt = ++old.attempt;
  save(root, grant, state);
  if (!isDeepStrictEqual(source.manifest, manifest(provider))) return "invalid";
  const checkpoint = old.rebuild ? undefined : old.checkpoint;
  const items = new Map((checkpoint ? old.items : []).map(item => [item.id, item]));
  const received = new Map<string, Item>();
  const seen = new Set<string>();
  let page: string | undefined;
  const deadline = performance.now() + 1000;
  for (let i = 0; i < 4; i++) {
    const input = request(grant, provider, checkpoint, page);
    const raw = await bounded(source, { ...input }, deadline - performance.now());
    const current = load(root, grant);
    const result = checked(raw, provider, input);
    // Denial applies to the whole grant even when a newer read won the cursor race.
    if (result.state === "blocked" && result.reason === "denied") {
      current.denied = true;
      current.pending = null;
      current.gmail.stale = current.calendar.stale = true;
      save(root, grant, current);
      return "denied";
    }
    if (current.denied || current[provider].attempt !== attempt || performance.now() >= deadline) return "invalid";
    if (result.state === "blocked") {
      if (result.reason === "reset") current[provider].rebuild = true;
      if (result.reason === "retry") current[provider].retryAt = now + result.retryAfterMs!;
      save(root, grant, current);
      return result.reason;
    }
    for (const item of result.items) {
      if (received.has(item.id) && !isDeepStrictEqual(received.get(item.id), item)) return "invalid";
      const previous = items.get(item.id);
      if (previous?.revision === item.revision && !isDeepStrictEqual(previous, item)) return "invalid";
      received.set(item.id, item);
      items.set(item.id, item);
    }
    if (result.state === "more") {
      if (seen.has(result.nextPage)) return "invalid";
      page = result.nextPage;
      seen.add(page);
      continue;
    }
    if ((old.through && result.through < old.through) ||
      !covered(grant, provider, old, i + 1, received, result) ||
      [...items.values()].some(item => item.observed > result.through)) return "invalid";
    current[provider] = { attempt, binding: old.binding, stale: false, items: [...items.values()],
      checkpoint: result.checkpoint, through: result.through };
    current.pending = decisions(current);
    save(root, grant, current);
    return "complete";
  }
  return "invalid";
}
