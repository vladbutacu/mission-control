import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { GoogleSource } from "../../connectors/google/index.ts";
import type { Discussion } from "../service/discussion.ts";
import type { SampleHistory } from "../service/sample-history.ts";
import { viewerInput } from "../service/viewer-input.ts";
import type { googleActions } from "./google-actions.ts";
import type { PersonalProposal } from "./contract.ts";
import { visibleReceipt, findSpace, spaceFor, type PersonalStore } from "./store.ts";
import { exact } from "../../memory/engine.ts";
import { controlRoutine, editRoutine, inventory, planRoutine, saveRoutine } from "./routines.ts";
import { changeReminder, reminderInput, saveReminder } from "./reminders.ts";
import { reviewDay } from "./memory-maintenance.ts";
import { linkSnapshot, linkVersion } from "./memory-link-review.ts";
import { duplicateMemory, memoryText, saveMemory } from "./memory.ts";

type Review = { refs: WeakMap<Discussion, string>; proposal: PersonalProposal; revision: number; context: string;
  validate?: () => Promise<boolean> };
export type Offer = (proposal: PersonalProposal) => { error: string } | undefined;

export function oneProposal(save: (proposal: PersonalProposal) => void): Offer {
  let pending = false;
  return proposal => {
    if (pending) return { error: "One proposal is already awaiting review. No further changes proposed." };
    pending = true;
    save(proposal);
    return undefined;
  };
}

export function grantsFor(sources: GoogleSource[]) {
  return sources.map(row => {
    if (!row.grant) throw Error("Missing grant");
    return row.grant;
  }).sort();
}

export function createDecisions(state: PersonalStore, actions: ReturnType<typeof googleActions>, timeZone: string, resetHistory: () => void,
  memoryChanged: () => void) {
  const reviews = new Map<string, Review>();
  let changing = false;
  let changingHistory = false;
  let generation = 0;

  function clear(id?: string) {
    if (id) reviews.delete(id);
    else reviews.clear();
  }

  function present(sample: Discussion["sample"], proposal?: PersonalProposal, validate?: () => Promise<boolean>) {
    if (!sample?.id) return;
    if (proposal && sample.revision !== undefined) {
      reviews.set(sample.id, { proposal, revision: sample.revision, context: sample.context, refs: new WeakMap(), ...(validate && { validate }) });
    } else clear(sample.id);
  }

  function pending(session: Discussion) {
    const review = reviews.get(session.sample?.id ?? "");
    return review && review.context === session.sample?.context && review.revision === session.sample.revision ? review : undefined;
  }

  // Reopening a chat can show the same proposal. Only the handle shown in this session can authorize it.
  function preview(session: Discussion) {
    const review = pending(session);
    if (!review) return;
    const ref = review.refs.get(session) ?? randomUUID();
    review.refs.set(session, ref);
    return { ...review.proposal, ref };
  }

  async function handle(req: IncomingMessage, session: Discussion, history: SampleHistory, grants: string[],
    current: () => boolean, authorized: () => boolean, sources: GoogleSource[] = []) {
    const ref = req.headers["x-target"];
    if (typeof ref !== "string" || changing || session.answering) return false;
    const action = req.url?.slice("/v1/personal/".length);
    if (action === "reconcile") {
      const receipt = visibleReceipt(await state.read(), grants, sources);
      const intent = receipt?.reply?.intent ?? receipt?.move?.intent;
      if (!current() || !receipt || intent !== ref || receipt.state !== "unverified") return false;
      if (!await actions.reconcile(receipt, grants) || !authorized()) return false;
      return state.receipt(grants, { ...receipt, state: "verified", at: Date.now() }, intent, authorized, sources);
    }
    if (action === "unlink" || action === "keep") {
      const expected = action === "unlink" ? (await viewerInput(req).catch(() => null))?.body : undefined;
      let updated = false;
      await state.update(data => {
        const row = findSpace(data, grants)?.records.find(item => item.ref === ref);
        if (!current() || !row || row.completed) return;
        if (action === "unlink") {
          if (!row.links?.length || row.review || expected !== linkVersion(row)) return;
          row.links = [];
          row.unlinked = true;
        } else {
          if (!row.review) return;
          delete row.review;
          row.confirmedAt = Date.now();
          row.nextCheck = row.confirmedAt + reviewDay;
        }
        updated = true;
      });
      if (updated) memoryChanged();
      return updated;
    }
    if (action === "renew") {
      const row = inventory(findSpace(await state.read(), grants)).find(item => item.ref === ref);
      if (!current() || !row?.renewal) return false;
      present(session.sample, planRoutine(row.minutes, row, true));
      return true;
    }
    if (action === "edit-routine") {
      const input = await viewerInput(req).then(value => {
        exact(value, "minutes", "previousNext", "next", ...(Object.hasOwn(value, "text") ? ["text"] : []));
        return value;
      }).catch(() => undefined);
      if (!input || !current()) return false;
      let accepted = false;
      await state.update(data => {
        if (current()) accepted = editRoutine(findSpace(data, grants), ref, input, Date.now());
      });
      return accepted;
    }
    if (action === "pause" || action === "resume" || action === "remove-routine") {
      let accepted = false;
      await state.update(data => {
        if (current()) accepted = controlRoutine(findSpace(data, grants), ref, action, Date.now());
      });
      return accepted;
    }
    if (action === "edit-reminder" || action === "remove-reminder") {
      const input = await reminderInput(req, action).catch(() => undefined);
      if (!input || !current()) return false;
      let accepted = false;
      await state.update(data => {
        if (current()) accepted = changeReminder(findSpace(data, grants), ref, input, timeZone, Date.now());
      });
      return accepted;
    }
    const review = pending(session);
    const proposal = review?.proposal;
    if (action === "confirm" || action === "cancel" || action === "revise") {
      if (!proposal || review?.refs.get(session) !== ref) return false;
      if (action === "cancel") {
        present(session.sample);
        return true;
      }
      if (action === "revise" && proposal.kind !== "google") return false;
    } else if (action !== "correct" && action !== "complete" && action !== "forget") return false;
    changing = true;
    try {
      const revision = session.sample?.revision;
      const chatId = session.sample?.id;
      if (revision === undefined || !chatId || !await history.chats.current({ id: chatId, revision }) || !current()) return false;
      if (proposal?.kind === "google" && (action === "confirm" || action === "revise")) {
        if (action === "revise") {
          const content = await viewerInput(req).catch(() => null);
          if (!current() || typeof content?.body !== "string" || pending(session) !== review) return false;
          try { present(session.sample, await actions.revise(proposal, content.body), review?.validate); }
          catch { return false; }
          return true;
        }
        if (!proposal.allowed || pending(session) !== review) return false;
        if (review?.validate && (!await review.validate() || pending(session) !== review)) {
          if (pending(session) === review) present(session.sample);
          return false;
        }
        present(session.sample);
        return await actions.execute(proposal, authorized,
          (receipt, key) => state.receipt(grants, receipt, key, authorized, sources), review?.validate);
      }
      const body = action === "correct" ? (await viewerInput(req).catch(() => null))?.body : undefined;
      if (action === "correct" && !memoryText(body)) return false;
      const replacement = action === "confirm" && proposal && "previous" in proposal ? proposal : undefined;
      if (action !== "confirm" || replacement) {
        const records = findSpace(await state.read(), grants)?.records ?? [];
        const original = records.find(item => item.ref === (replacement?.replace ?? ref));
        if (!original || (action === "complete" && (original.kind !== "follow-up" || original.completed))) return false;
        if (replacement && (original.text !== replacement.previous || linkSnapshot(original) !== replacement.previousLinks)) return false;
        if ((action === "correct" || replacement) && !original.completed &&
            duplicateMemory(records, replacement?.kind ?? original.kind, replacement?.text ?? body, original.ref)) return false;
        if (!current()) return false;
        changingHistory = true;
        generation++;
        clear();
        resetHistory();
        await history.invalidate("memory");
      } else {
        if (pending(session) !== review) return false;
        clear(chatId);
      }
      let accepted = false;
      await state.update(data => {
        if (!current()) return;
        const space = spaceFor(data, grants);
        const at = Date.now();
        if (action === "confirm" && proposal && proposal.kind !== "google") {
          if (proposal.kind === "routine") {
            accepted = saveRoutine(space, proposal, at);
            return;
          }
          if (proposal.kind === "reminder") {
            accepted = saveReminder(space, proposal, at);
            return;
          }
          accepted = saveMemory(space.records, proposal, chatId, at);
          return;
        } else {
          const index = space.records.findIndex(row => row.ref === ref);
          const item = space.records[index];
          if (!item) return;
          if (action === "forget") space.records.splice(index, 1);
          else if (action === "correct") {
            accepted = saveMemory(space.records, { ref, kind: item.kind, text: body.trim(), replace: ref, previous: item.text }, chatId, at);
            return;
          } else space.records[index] = { ...item, links: [], ref: randomUUID(), completed: at };
        }
        accepted = true;
      });
      if (accepted && (action !== "confirm" || (proposal && ["fact", "preference", "follow-up"].includes(proposal.kind)))) {
        memoryChanged();
      }
      return accepted;
    } finally { changing = false; changingHistory = false; }
  }

  return { present, preview, clear, handle, guard(purpose: "reply" | "version") {
    const start = generation;
    return () => !(purpose === "reply" ? changingHistory : changing) && start === generation;
  } };
}
