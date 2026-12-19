import { randomUUID } from "node:crypto";
import { activityComponent, type ActivitySurface } from "../../shared/assistant-visual.ts";
import type { Transaction } from "../../core/storage/transactions.ts";

import { activePath, choose, continuation, importPrevious } from "./continuations.ts";

type Saved = { text: string; answer: string; id: string; sentAt: number; answeredAt: number };
type Activity = { memoryRefs?: string[]; activity?: true; visual?: ActivitySurface };
export type Exchange = Activity & { versions?: string[]; editable?: false; text: string; answer: string; id?: string; sentAt?: number; answeredAt?: number };
export type ChatProgress = { status: "completed" } | {
  status: "thinking" | "queued" | "failed"; text: string; edit?: string; sentAt: number; draftRevision?: number;
};
export type Summary = { status?: ChatProgress["status"]; id: string; revision: number; draftRevision: number; title: string; updatedAt?: number; topic?: string; preview?: string; hasDraft?: boolean };
export type Conversation = Summary & {
  progress?: ChatProgress; draft: string; position: number; evidence?: string;
  conversations: Summary[]; turns: Exchange[]; earlier?: Exchange[]; contextStart: number; globalRevision: number;
};
type Current = { id: string; revision: number };
type Request = Current & { draftRevision: number; edit?: string };
export type Control = Current & (
  | { action: "new" }
  | { action: "version"; target: string }
  | { action: "select"; target: string }
  | { action: "discuss"; target: string; evidence: string }
  | { action: "rename"; target: string; targetRevision: number; title: string }
  | { action: "delete"; target: string; targetRevision: number; targetDraftRevision: number }
  | { action: "draft"; draft: string; position: number; draftRevision: number; pendingDraft?: string }
);
type Row = Omit<Conversation, "conversations" | "turns" | "earlier" | "contextStart" | "globalRevision">;
type Run = <T>(work: (tx: Transaction) => Promise<T>) => Promise<T>;

export async function migrateConversations(tx: Transaction) {
  await tx.run("ALTER TABLE profiles ADD COLUMN selected TEXT");
  await tx.run(`CREATE TABLE chats (
    profile TEXT REFERENCES profiles(profile), id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '',
    revision INTEGER NOT NULL, titleRevision INTEGER NOT NULL DEFAULT 0, updatedAt INTEGER, topic TEXT, evidence TEXT,
    draft TEXT NOT NULL DEFAULT '', position INTEGER NOT NULL DEFAULT -1, draftRevision INTEGER NOT NULL DEFAULT 0,
    UNIQUE(profile, topic, evidence)) STRICT`);
  await tx.run("ALTER TABLE exchanges ADD COLUMN chat TEXT");
  await tx.run("ALTER TABLE exchanges ADD COLUMN id TEXT");
  await tx.run("ALTER TABLE exchanges ADD COLUMN sentAt INTEGER");
  await tx.run("ALTER TABLE exchanges ADD COLUMN answeredAt INTEGER");
  await tx.run("CREATE INDEX conversation_turns ON exchanges(profile, chat, revision)");
}

export async function migrateRequests(tx: Transaction) {
  await tx.run("ALTER TABLE chats ADD COLUMN generation INTEGER NOT NULL DEFAULT 0");
}

export async function migrateActivity(tx: Transaction) {
  await tx.run("ALTER TABLE exchanges ADD COLUMN activity INTEGER NOT NULL DEFAULT 0");
  await tx.run("ALTER TABLE exchanges ADD COLUMN sourceRead INTEGER NOT NULL DEFAULT 0");
  await tx.run("ALTER TABLE exchanges ADD COLUMN visual TEXT");
}

export async function migrateMemoryReferences(tx: Transaction) {
  await tx.run("ALTER TABLE exchanges ADD COLUMN memoryRefs TEXT");
}

function serializeVisual(turn: Activity) {
  try {
    if (turn.visual && activityComponent(turn.visual)) return JSON.stringify(turn.visual);
  } catch { /* An invalid visual must not discard the answer or its access boundary. */ }
  return null;
}

function snapshot(value: string | null): Activity {
  if (value === null) return {};
  try {
    const visual = JSON.parse(value);
    if (activityComponent(visual)) return { visual };
  } catch { /* The answer remains readable if the optional surface is damaged. */ }
  return {};
}

async function create(tx: Transaction, profile: string, topic?: string, evidence?: string) {
  const id = randomUUID();
  await tx.run(`INSERT INTO chats(profile, id, revision, topic, evidence)
    SELECT profile,?, revision,?,? FROM profiles WHERE profile=?`, [id, topic ?? null, evidence ?? null, profile]);
  return id;
}

async function advance(tx: Transaction, profile: string) {
  await tx.run("UPDATE profiles SET revision=revision+1 WHERE profile=?", [profile]);
  const [row] = await tx.all<{ revision: number }>("SELECT revision FROM profiles WHERE profile=?", [profile]);
  if (!row || !Number.isSafeInteger(row.revision)) throw Error("Invalid revision");
  return row.revision;
}

export function conversations(profile: string, transaction: Run) {
  async function exists(tx: Transaction, row: Current) {
    return !!(await tx.all("SELECT 1 FROM chats WHERE profile=? AND id=? AND revision=?", [profile, row.id, row.revision])).length;
  }

  async function read(id?: string, access?: string): Promise<Conversation> {
    return transaction(async tx => {
      if (access && await tx.run(`UPDATE profiles SET accessAt=revision, revision=revision+(revision>0), access=?
        WHERE profile=? AND access IS NOT ?`, [access, profile, access])) {
        await tx.run("UPDATE chats SET revision=(SELECT revision FROM profiles WHERE profile=?) WHERE profile=?", [profile, profile]);
      }
      const [legacy] = await tx.all("SELECT 1 FROM exchanges WHERE profile=? AND chat IS NULL LIMIT 1", [profile]);
      if (legacy) {
        const previous = await create(tx, profile);
        await tx.run("UPDATE chats SET title='Previous chat' WHERE id=?", [previous]);
        await importPrevious(tx, profile, previous);
        await tx.run("UPDATE profiles SET selected=? WHERE profile=?", [previous, profile]);
      }
      const [p] = await tx.all<{ selected: string | null; revision: number; earlier: number; accessAt: number }>(
        "SELECT selected, revision, earlier, accessAt FROM profiles WHERE profile=?", [profile]);
      if (!p) throw Error("Missing profile");
      const list = await tx.all<Omit<Summary, "topic" | "hasDraft" | "preview"> & {
        topic: string | null; pending: number; snippet: string | null;
      }>(`SELECT id, topic, MAX(revision,titleRevision) AS revision, draftRevision, draft<>'' AS pending,
        (SELECT substr(e.text,1,100) FROM exchanges e WHERE e.profile=chats.profile AND e.chat=chats.id
          AND e.revision=chats.revision AND e.activity=0 AND e.sourceRead=0) AS snippet,
        CASE WHEN title='' AND draft<>'' THEN 'Draft' ELSE title END AS title, updatedAt FROM chats
        WHERE profile=? ORDER BY updatedAt DESC, revision DESC`, [profile]);
      const selected = list.find(row => row.id === id) ?? list.find(row => row.id === p.selected) ?? list[0];
      const key = selected?.id ?? await create(tx, profile);
      if (!selected || !list.some(row => row.id === p.selected)) {
        await tx.run("UPDATE profiles SET selected=? WHERE profile=?", [key, profile]);
      }
      const [chat] = await tx.all<Row>("SELECT id, title, revision, updatedAt, topic, evidence, draft, position, draftRevision FROM chats WHERE profile=? AND id=?", [profile, key]);
      if (!chat) throw Error("Missing conversation");
      const rows = await tx.all<Saved & { activity: number; memoryRefs: string | null; visual: string | null; revision: number; predecessor: number | null; chosen: number }>(
        "SELECT predecessor, chosen, revision, id, text, answer, sentAt, answeredAt, activity, visual, memoryRefs FROM exchanges WHERE profile=? AND chat=? ORDER BY revision", [profile, key]);
      const earlier: Exchange[] = [], turns: Exchange[] = [];
      let contextStart = 0;
      for (const { revision, text, answer, id, sentAt, answeredAt, versions, activity, visual, memoryRefs } of continuation(rows, Math.max(p.earlier, p.accessAt))) {
        if (activity && revision <= p.accessAt) continue;
        (revision <= p.earlier ? earlier : turns).push({ id, text, answer, ...snapshot(visual),
          ...(memoryRefs && { memoryRefs: JSON.parse(memoryRefs) }), ...(activity && { activity: true as const }), ...(versions && { versions }),
          ...(revision <= Math.max(p.earlier, p.accessAt) && { editable: false as const }), ...(sentAt != null && { sentAt }), ...(answeredAt != null && { answeredAt }) });
        if (revision > p.earlier && revision <= p.accessAt) contextStart++;
      }
      const summaries = list.filter(row => row.title).map(({ updatedAt, topic, snippet, pending, ...row }) =>
        ({ ...row, ...(pending && { hasDraft: true }), ...(snippet && { preview: snippet }), ...(topic && { topic }), ...(updatedAt != null && { updatedAt }) }));
      const { topic, evidence, updatedAt, ...base } = chat;
      return { ...base, title: chat.title || "New chat", ...(topic && { topic, evidence }), ...(updatedAt != null && { updatedAt }),
        turns, ...(earlier.length && { earlier }), conversations: summaries, contextStart, globalRevision: p.revision };
    });
  }

  async function edit(input: Control, allowed: () => boolean) {
    return transaction(async tx => {
      if (!allowed() || !await exists(tx, input)) return;
      let id = input.id;
      switch (input.action) {
        case "draft": {
          const saved = await tx.run(`UPDATE chats SET updatedAt=CASE WHEN draft<>? THEN ? ELSE updatedAt END,
            draft=?, position=?, draftRevision=draftRevision+1 WHERE profile=? AND id=?
            AND (draftRevision=? OR (draftRevision=? AND draft=?))`,
            [input.draft, Date.now(), input.draft, input.position, profile, id, input.draftRevision,
              input.draftRevision + 1, input.pendingDraft ?? null]);
          if (!saved) return;
          await advance(tx, profile);
          break;
        }
        case "version": {
          if (!await choose(tx, profile, id, input.target)) return;
          const revision = await advance(tx, profile);
          await tx.run("UPDATE chats SET revision=?, updatedAt=? WHERE profile=? AND id=?", [revision, Date.now(), profile, id]);
          break;
        }
        case "select":
          if (!(await tx.all("SELECT 1 FROM chats WHERE profile=? AND id=?", [profile, input.target])).length) return;
          id = input.target;
          break;
        case "new": {
          const [blank] = await tx.all<{ id: string }>("SELECT id FROM chats WHERE profile=? AND topic IS NULL AND title='' AND draft='' LIMIT 1", [profile]);
          id = blank?.id ?? await create(tx, profile);
          break;
        }
        case "discuss": {
          const [found] = await tx.all<{ id: string }>("SELECT id FROM chats WHERE profile=? AND topic=? AND evidence=?", [profile, input.target, input.evidence]);
          id = found?.id ?? await create(tx, profile, input.target, input.evidence);
          break;
        }
        case "rename":
        case "delete": {
          const [target] = await tx.all<{ draftRevision: number }>(`SELECT draftRevision FROM chats
            WHERE profile=? AND id=? AND MAX(revision,titleRevision)=?`, [profile, input.target, input.targetRevision]);
          if (!target || (input.action === "delete" && input.targetDraftRevision !== target.draftRevision)) return;
          const revision = await advance(tx, profile);
          if (input.action === "rename") {
            await tx.run("UPDATE chats SET title=?, titleRevision=? WHERE profile=? AND id=?", [input.title, revision, profile, input.target]);
          } else {
            await tx.run("DELETE FROM exchanges WHERE profile=? AND chat=?", [profile, input.target]);
            await tx.run("DELETE FROM chats WHERE profile=? AND id=?", [profile, input.target]);
            if (input.target === id) {
              const [next] = await tx.all<{id: string}>("SELECT id FROM chats WHERE profile=? ORDER BY updatedAt DESC, revision DESC LIMIT 1",[profile]);
              id = next?.id ?? await create(tx, profile);
            }
          }
          break;
        }
      }
      if (input.action !== "draft") await tx.run("UPDATE profiles SET selected=? WHERE profile=?", [id, profile]);
      if (!allowed()) throw Error("Conversation changed");
      return id;
    });
  }

  async function begin(chat: Request, _text: string, allowed: () => boolean) {
    return transaction(async tx => {
      const [row] = await tx.all<{ title: string; titleRevision: number; generation: number }>(
        "SELECT title, titleRevision, generation FROM chats WHERE profile=? AND id=? AND revision=? AND draftRevision=?",
        [profile, chat.id, chat.revision, chat.draftRevision]);
      if (!row || !allowed()) return;
      if (chat.edit !== undefined) {
        const path = await activePath(tx, profile, chat.id);
        if (!path.some(step => step.id === chat.edit && step.revision > step.cutoff)) return;
        await tx.run("UPDATE chats SET generation=generation+1 WHERE profile=? AND id=?", [profile, chat.id]);
        row.generation++;
      }
      // An in-flight first turn must never be reused as a blank conversation.
      if (!row.title) {
        await tx.run("UPDATE chats SET title=?, updatedAt=? WHERE profile=? AND id=?", ["Untitled chat", Date.now(), profile, chat.id]);
      }
      return { ...chat, generation: row.generation, nameChat: row.titleRevision === 0 };
    });
  }

  async function append(chat: Request & { generation: number }, turn: Saved & Activity & { sourceRead?: true; chatTitle?: string }, allowed: () => boolean) {
    return transaction(async tx => {
      if (!allowed() || !(await tx.all("SELECT 1 FROM chats WHERE profile=? AND id=? AND revision=? AND generation=?",
        [profile, chat.id, chat.revision, chat.generation])).length) return;
      const path = await activePath(tx, profile, chat.id);
      const old = path.find(step => step.id === chat.edit && step.revision > step.cutoff);
      if (chat.edit !== undefined && !old) return;
      const revision = await advance(tx, profile);
      if (old) {
        await tx.run("UPDATE exchanges SET chosen=0 WHERE profile=? AND revision=?", [profile, old.revision]);
      } else {
        await tx.run(`UPDATE chats SET draft=CASE WHEN draftRevision=? AND draft=? THEN '' ELSE draft END,
          draftRevision=draftRevision+1, position=-1 WHERE profile=? AND id=?`, [chat.draftRevision, turn.text, profile, chat.id]);
      }
      await tx.run(`UPDATE chats SET revision=?, updatedAt=?,
        title=CASE WHEN titleRevision=0 THEN COALESCE(?,title) ELSE title END,
        titleRevision=CASE WHEN titleRevision=0 AND ? IS NOT NULL THEN ? ELSE titleRevision END
        WHERE profile=? AND id=?`, [revision, turn.answeredAt, turn.chatTitle ?? null, turn.chatTitle ?? null, revision, profile, chat.id]);
      const predecessor = old ? old.predecessor : path.at(-1)?.revision ?? null;
      const parent = path.find(step => step.revision === predecessor);
      // A chart can use a prior read. Protect its source and dependent replies on this branch only.
      const prefix = turn.visual && parent ? path.filter(step => step.revision > step.cutoff && step.revision <= parent.revision) : [];
      const firstRead = prefix.findIndex(step => step.sourceRead);
      if (firstRead >= 0) {
        await tx.run(`UPDATE exchanges SET activity=1 WHERE profile=? AND chat=? AND revision IN (SELECT value FROM json_each(?))`,
          [profile, chat.id, JSON.stringify(prefix.slice(firstRead).map(step => step.revision))]);
      }
      const activity = Number(turn.activity || firstRead >= 0 || (!!parent?.activity && parent.revision > parent.cutoff));
      await tx.run(`INSERT INTO exchanges(profile, revision, text, answer, chat, id, sentAt, answeredAt, predecessor, activity, sourceRead, visual, memoryRefs)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`, [profile, revision, turn.text, turn.answer, chat.id, turn.id, turn.sentAt,
        turn.answeredAt, predecessor, activity, Number(!!turn.sourceRead), serializeVisual(turn), turn.memoryRefs ? JSON.stringify(turn.memoryRefs) : null]);
      if (!allowed()) throw Error("Conversation changed");
      return revision;
    });
  }

  return { read, edit, begin, append, current: (row: Current) => transaction(tx => exists(tx, row)) };
}
