import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Advisory } from "./memory/advisory.ts";
import type { ReviewSession } from "./source-controls.ts";
import type { startAdvisoryService } from "./supervisor.ts";

type Controls = Pick<Awaited<ReturnType<typeof startAdvisoryService>>, "read" | "review">;
type Binding = { id: string; ref: string; digest: string; forget: boolean };
export type MemoryPreview = { review: string; expiresAt: number };
export type MemoryReceipt = { id: string; status: "saved" | "forgotten"; revision: number };
export type Located = { id: string; status: "located"; revision: number };
export type MemorySession = {
  proposals?: Map<string, Binding>;
  pending?: MemoryPreview & { binding: Binding };
  question?: string;
  locating?: boolean;
};

function code() {
  return randomBytes(24).toString("base64url");
}

function digest(item: Advisory) {
  return createHash("sha256").update(JSON.stringify(item)).digest("hex");
}

// Keep only opaque bindings in the viewer. Expired and forgotten details must leave with the snapshot.
export function projectMemory(session: MemorySession, advisories: Advisory[]) {
  delete session.question;
  const prior = new Map([...session.proposals ?? []].map(([key, row]) => [row.digest, key]));
  const current = new Map<string, Binding>();
  const items = advisories.map(item => {
    const { id, proposal } = item;
    if (item.status === "clarify" && id) {
      session.question = id;
      return { id, status: item.status };
    }
    if (!proposal) return item;
    if (!id || !proposal.ref || item.status !== "ready") throw Error("Incomplete review");
    const hash = digest(item);
    const key = prior.get(hash) ?? code();
    current.set(key, { id, ref: proposal.ref, digest: hash, forget: proposal.action === "forget" });
    return { ...item, proposal: { ...proposal, ref: key } };
  });
  session.proposals = current;
  if (session.pending && ![...current.values()].some(row => row.digest === session.pending?.binding.digest)) {
    delete session.pending;
  }
  return items;
}

export async function clarifyMemory(clarify: Awaited<ReturnType<typeof startAdvisoryService>>["clarify"],
  session: MemorySession & ReviewSession, request: IncomingMessage, valid: () => boolean,
  finish: (status: number, data?: unknown) => void) {
  const headers = request.headersDistinct;
  const sources = headers["x-source"];
  const questions = headers["x-question"];
  if (sources?.length !== 1 || questions?.length !== 1 || !sources[0] || !questions[0] ||
      Object.keys(headers).some(name => name.startsWith("x-") && name !== "x-source" && name !== "x-question")) {
    return finish(422);
  }
  const source = session.refs?.get(sources[0]);
  if (source?.state !== "active") return finish(403);
  if (session.locating || session.question !== questions[0]) return finish(409);
  const { scope, epoch } = source;
  session.locating = true;
  const result = await clarify(questions[0], { scope, epoch }, valid).finally(() => { delete session.locating; });
  if (result.status === "conflict") return finish(409);
  if (result.status !== "ready" || !result.id || result.revision === undefined || result.proposal) return finish(503);
  if (session.question === questions[0]) delete session.question;
  return finish(200, { id: result.id, status: "located", revision: result.revision } satisfies Located);
}

export async function memoryControl({ read, review }: Controls, session: MemorySession, request: IncomingMessage,
  valid: () => boolean, finish: (status: number, data?: unknown) => void) {
  const headers = request.headersDistinct;
  const preview = request.url === "/v1/memory/preview";
  const field = preview ? "x-memory" : "x-review";
  const values = headers[field];
  if (values?.length !== 1 || !values[0] || Object.keys(headers).some(name => name.startsWith("x-") && name !== field)) {
    return finish(422);
  }
  if (preview) {
    const binding = session.proposals?.get(values[0]);
    if (!binding) return finish(403);
    const current = await read();
    if (!valid() || !current.advisories?.some(item => item.id === binding.id && digest(item) === binding.digest)) {
      return finish(409);
    }
    const issued = { review: code(), expiresAt: Date.now() + 30000 };
    session.pending = { ...issued, binding };
    return finish(200, issued);
  }
  const pending = session.pending;
  if (!pending || pending.review !== values[0]) return finish(409);
  delete session.pending;
  if (request.url === "/v1/memory/cancel") return finish(204);
  const fresh = () => valid() && Date.now() < pending.expiresAt;
  if (!fresh()) return finish(409);
  const { ref, id, forget } = pending.binding;
  const result = await review(ref, fresh);
  if (result.status === "conflict") return finish(409);
  const status = forget ? "forgotten" : "saved";
  if (result.id !== id || result.status !== status || result.revision === undefined) return finish(503);
  return finish(200, { id, status, revision: result.revision } satisfies MemoryReceipt);
}
