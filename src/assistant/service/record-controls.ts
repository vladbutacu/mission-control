import type { IncomingMessage } from "node:http";
import { randomBytes } from "node:crypto";
import { exact, integer, label, requireValid } from "../../memory/engine.ts";
import type { Lease } from "./lifecycle.ts";
import type { RecordInput, RecordEdit, RecordPage, RecordPreview, RecordReceipt } from "./memory/records.ts";
import type { ReviewSession } from "./source-controls.ts";
import type { startAdvisoryService } from "./supervisor.ts";
import { viewerInput } from "./viewer-input.ts";

type Manage = Awaited<ReturnType<typeof startAdvisoryService>>["manage"];
export type RecordRequest =
  | { op: "list"; source: string; before?: number; revision?: number; target?: number; subject?: string }
  | { op: "preview"; source: string; revision: number; edit: RecordEdit }
  | { op: "cancel" | "confirm"; review: string };
export type EditReview = Omit<RecordPreview, "approval"> & { review: string; expiresAt: number };
export type RecordResponse = RecordPage | EditReview | RecordReceipt;
export type RecordSession = {
  page?: { source: string; revision: number; visible: Set<number>; history: number; expiresAt: number };
  edit?: { review: string; expiresAt: number; input: RecordInput; lease: Lease; source: string };
};

async function read(req: IncomingMessage): Promise<RecordRequest> {
  const input = await viewerInput(req);
  if (input.op === "confirm" || input.op === "cancel") {
    exact(input, "op", "review");
    requireValid(label(input.review));
    return input;
  }
  requireValid(label(input.source));
  if (input.op === "list") {
    const optional = ["before", "revision", "target", "subject"].filter(k => Object.hasOwn(input, k));
    exact(input, "op", "source", ...optional);
    for (const key of optional) requireValid(key === "subject" ? label(input[key]) : integer(input[key]) && (key === "revision" || input[key] > 0));
    requireValid(input.before === undefined || (input.before > 0 && input.revision !== undefined));
    return input;
  }
  exact(input, "op", "source", "revision", "edit");
  requireValid(input.op === "preview" && integer(input.revision));
  const { edit } = input;
  if (edit.action === "clear") exact(edit, "action");
  else {
    requireValid(integer(edit.target) && edit.target > 0);
    if (edit.action === "correct") {
      exact(edit, "action", "target", "value");
      requireValid(label(edit.value) && edit.value.trim() === edit.value);
    } else {
      exact(edit, "action", "target");
      requireValid(edit.action === "stop" || edit.action === "forget");
    }
  }
  return input;
}

function code() {
  return randomBytes(24).toString("base64url");
}

export async function recordControl(manage: Manage, session: RecordSession & ReviewSession, req: IncomingMessage,
  active: () => boolean, finish: (status: number, data?: RecordResponse) => void) {
  const input = await read(req).catch(() => null);
  if (!input) return finish(422);
  if (!active()) return finish(409);
  if ("review" in input) {
    const edit = session.edit;
    if (!edit || edit.review !== input.review) return finish(409);
    delete session.edit;
    if (input.op === "cancel") return finish(204);
    const page = session.page;
    const valid = () => active() && !!page && session.page === page && Date.now() < edit.expiresAt &&
      session.refs?.get(edit.source)?.state === "active";
    if (!valid()) return finish(409);
    const result = await manage(edit.lease, edit.input, valid);
    if (result.kind === "receipt") {
      delete session.page;
      return finish(200, result);
    }
    return finish(result.kind === "conflict" || !valid() ? 409 : 503);
  }
  const { source, ...command } = input;
  const holder = session.refs?.get(source);
  if (!holder || holder.state !== "active") return finish(403);
  const lease = { scope: holder.scope, epoch: holder.epoch };
  const at = Date.now();
  if (command.op === "list") {
    delete session.edit;
    delete session.page;
    const page = await manage(lease, command, active);
    if (!active() || page.kind === "conflict") return finish(409);
    if (page.kind !== "page") return finish(503);
    const expiresAt = at + (page.validFor ?? 300000);
    if (expiresAt <= Date.now()) return finish(409);
    session.page = { source, revision: page.revision, history: page.history, expiresAt,
      visible: new Set(page.rows.map(row => row.revision)) };
    return finish(200, { ...page, validFor: expiresAt - Date.now() });
  }
  const page = session.page;
  if (!page || page.source !== source || command.revision !== page.revision || page.expiresAt <= at ||
      (command.edit.action === "clear" ? !page.history : !page.visible.has(command.edit.target))) return finish(409);
  const change = { ...command, requestId: code() };
  const result = await manage(lease, change, active);
  if (!active() || result.kind === "conflict" || session.page !== page) return finish(409);
  if (result.kind !== "preview") return finish(503);
  const { approval, ...preview } = result;
  const review = code();
  const expiresAt = Math.min(page.expiresAt, at + Math.min(30000, result.validFor ?? 30000));
  if (expiresAt <= Date.now()) return finish(409);
  session.edit = { source, lease, review, expiresAt, input: { ...change, op: "confirm", approval } };
  return finish(200, { ...preview, review, expiresAt });
}
