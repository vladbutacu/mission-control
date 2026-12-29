import { createHash } from "node:crypto";
import { readJsonFile, updateJsonFile } from "../core/infra/fs.ts";
import type { UpstreamIssue } from "../core/types.ts";
import type { AutomationSource } from "./automation-sources.ts";
import { hasMcLabel, trustedText, type AutomationSignal } from "./automation-policy.ts";
import { issueEndpoint } from "./issue-closure-provider.ts";
import { parseGitIssueUrl } from "./repo-bind.ts";

interface Actor { id?: number; bot?: boolean; user_type?: string }
interface TextRecord {
  id?: number;
  body?: string;
  author?: Actor;
  created_at?: string;
  updated_at?: string;
  last_edited_at?: string | null;
  last_edited_by?: Actor | null;
  system?: boolean;
  noteable_type?: string;
  noteable_iid?: number;
}
interface Issue extends TextRecord {
  project_id?: number;
  iid?: number;
  web_url?: string;
  state?: string;
  labels?: string[];
  description?: string;
}
interface LabelEvent {
  id?: number;
  action?: string;
  created_at?: string;
  label?: { name?: string };
}

function numericId(actor?: Actor) {
  return actor && Number.isSafeInteger(actor.id) && actor.id! > 0 && actor.bot !== true &&
    (!actor.user_type || actor.user_type === "human") ? String(actor.id) : undefined;
}

function requestText(record: TextRecord, body: string, source: AutomationSource, description: boolean) {
  const author = numericId(record.author);
  const created = Date.parse(record.created_at ?? "");
  const updated = Date.parse(record.updated_at ?? "");
  const editedAt = record.last_edited_at ? Date.parse(record.last_edited_at) : NaN;
  // GitLab's issue updated_at also changes for labels and other activity. Without
  // explicit editor evidence, a changed timestamp cannot establish authorship.
  const unedited = (description && record.last_edited_at === null) ||
    (!Number.isFinite(editedAt) && Number.isFinite(created) && created === updated);
  const editor = numericId(record.last_edited_by ?? undefined);
  const edited = !unedited;
  if (!trustedText({ body, author, edited, editor }, source.authors)) return;
  if (description && record.last_edited_at && !Number.isFinite(editedAt)) return;
  return { author: author!, changedAt: edited ? editedAt : created };
}

export async function gitlabSignal(issue: UpstreamIssue, source: AutomationSource, token: string,
  retiredAt?: number, root?: string, fetchImpl: typeof fetch = fetch): Promise<AutomationSignal | undefined> {
  const expected = parseGitIssueUrl("gitlab", issue.url);
  if (issue.provider !== "gitlab" || source.provider !== "gitlab" || issue.connectionId !== source.connectionId ||
      !/^[1-9]\d*$/.test(source.source) || issue.project !== source.source ||
      !expected || expected.id !== issue.id || !/^[1-9]\d*$/.test(issue.id)) {
    throw Error("Invalid GitLab issue identity.");
  }
  const endpoint = issueEndpoint(issue);
  const signal = AbortSignal.timeout(15000);
  const get = async (url: string) => {
    const response = await fetchImpl(url, { headers: { Authorization: "Bearer " + token }, redirect: "error", signal });
    if (!response.ok) throw Error("GitLab request verification failed.");
    return response;
  };
  const current = await (await get(endpoint)).json() as Issue;
  const actual = current.web_url ? parseGitIssueUrl("gitlab", current.web_url) : undefined;
  if (String(current.project_id) !== source.source || String(current.iid) !== issue.id ||
      !actual || actual.slug.toLowerCase() !== expected.slug.toLowerCase() || actual.id !== issue.id ||
      !["opened", "closed"].includes(current.state ?? "") || !Array.isArray(current.labels)) {
    throw Error("GitLab did not confirm the issue identity.");
  }
  if (current.state !== "opened") return;
  const verified = new Map<string, boolean>();
  async function human(id: string) {
    if (!source.authors.includes(id)) return false;
    const cached = verified.get(id);
    if (cached !== undefined) return cached;
    const user = await (await get("https://gitlab.com/api/v4/users/" + id)).json() as Actor;
    const valid = String(user.id) === id && user.bot === false && (!user.user_type || user.user_type === "human");
    verified.set(id, valid);
    return valid;
  }
  if (retiredAt === undefined && hasMcLabel(current.labels)) return { kind: "MC label", id: "MC" };
  if (typeof current.description === "string") {
    const request = requestText(current, current.description, source, true);
    if (request && (retiredAt === undefined || request.changedAt > retiredAt) && await human(request.author) &&
        (current.last_edited_at == null || await human(numericId(current.last_edited_by ?? undefined) ?? ""))) {
      return { kind: "@mc description", id: issue.id, author: request.author };
    }
  }
  async function pages(path: string, visit: (item: unknown) => Promise<AutomationSignal | undefined>) {
    const file = "data/state/gitlab-request-pages.json";
    const key = createHash("sha256").update(JSON.stringify([
      source.connectionId, source.account, source.source, source.revision, issue.id, path, retiredAt
    ])).digest("hex");
    const cursor = root ? (await readJsonFile<Record<string, number>>(root, file, {}))[key] : undefined;
    const save = async (page: number) => {
      if (root) await updateJsonFile<Record<string, number>>(root, file, {}, state => {
        if (page === 1) delete state[key];
        else state[key] = page;
        return state;
      });
    };
    let page = Number.isSafeInteger(cursor) && cursor! > 0 ? cursor! : 1;
    for (let count = 0; count < 20; count++, page++) {
      const response = await get(`${endpoint}/${path}?per_page=100&page=${page}`);
      const rows: unknown = await response.json();
      if (!Array.isArray(rows) || rows.length > 100) throw Error("Incomplete GitLab notes.");
      for (const row of rows) {
        const result = await visit(row);
        if (result) {
          await save(page);
          return result;
        }
      }
      const next = response.headers.get("x-next-page");
      if (next === "" || next === null && rows.length < 100) {
        await save(1);
        return;
      }
      if (next !== null && next !== String(page + 1)) throw Error("Invalid GitLab pagination.");
      await save(page + 1);
    }
    throw Error("Incomplete GitLab notes.");
  }
  if (retiredAt !== undefined && hasMcLabel(current.labels)) {
    const label = await pages("resource_label_events", async item => {
      const event = item as LabelEvent;
      if (event.action === "add" && event.label?.name && hasMcLabel([event.label.name]) &&
          Number.isSafeInteger(event.id) && Date.parse(event.created_at ?? "") > retiredAt) {
        return { kind: "MC label", id: String(event.id) };
      }
    });
    if (label) return label;
  }
  return pages("notes", async item => {
    const note = item as TextRecord;
    if (note.system !== false || !Number.isSafeInteger(note.id) || !note.id || typeof note.body !== "string" ||
        note.noteable_type !== undefined && note.noteable_type !== "Issue" ||
        note.noteable_iid !== undefined && String(note.noteable_iid) !== issue.id ||
        !(Date.parse(note.created_at ?? "") > Math.max(source.since, retiredAt ?? 0))) return;
    const request = requestText(note, note.body, source, false);
    if (request && await human(request.author) &&
        (note.last_edited_at == null || await human(numericId(note.last_edited_by ?? undefined) ?? ""))) {
      return { kind: "@mc comment", id: String(note.id), text: note.body, author: request.author };
    }
  });
}
