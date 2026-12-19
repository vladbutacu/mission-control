import type { Transaction } from "../../../core/storage/transactions.ts";
import { retrieveEvidence, type EvidenceAccess } from "../../memory-retrieval.ts";
import { createMemory, type MemoryRevision } from "../../memory-revisions.ts";
import type { Citation, Resolved } from "./advisory.ts";
import type { Relation } from "./contract.ts";
import { authorized } from "./read.ts";

type Row = Pick<MemoryRevision, "revision" | "subject" | "learnedAt" | "from" | "until"> &
  { assertion: string; metadata: string | null; edges: string; expiresAt?: number | null };

export async function projectEvidence(tx: Transaction, input: Resolved, now: number, selection: "subject" | "record") {
  const { subject, citations } = input;
  // An explicit edit reviews one authorized row and its reverse impact. Earlier replies
  // that depend on the old value cannot serve as evidence for its replacement.
  const exact = selection === "record" || input.change?.action === "forget";
  const ids = [...citations, input.change?.target ?? 0];
  const rows = await tx.all<Row>(`WITH RECURSIVE linked(id) AS (
    SELECT revision FROM evidence e WHERE (subject=?4 OR revision IN (SELECT value FROM json_each(?5)))
      AND ${authorized("e")}
    UNION SELECT target FROM edges JOIN linked ON source=id WHERE ?6=1 LIMIT 65
  ) SELECT e.revision,e.subject,e.learnedAt,e.starts AS "from",e.ends AS until,e.expiresAt,e.assertion,m.metadata,
    (SELECT json_group_array(json_object('revision',target,'kind',kind)) FROM edges WHERE source=e.revision) AS edges
    FROM evidence e LEFT JOIN reviewed m USING(revision)
    WHERE e.revision IN (SELECT id FROM linked) AND ${authorized("e")} ORDER BY e.revision LIMIT 65`,
    [now, now, now, exact ? null : subject, JSON.stringify(ids), exact ? 0 : 1]);
  if (rows.length > 12) return { evidence: [], incomplete: true };
  return select(rows, input, now, ids, exact);
}

function select(rows: Row[], input: Resolved, now: number, ids: number[], exact: boolean) {
  const { lease: { scope }, subject, request } = input;
  // The revision engine validates a contiguous snapshot. Translate its local indices in both directions.
  const indexes = new Map(rows.map((row, i) => [row.revision, i + 1]));
  const access = new Map<number, EvidenceAccess>();
  const originals: Citation[] = [];
  const revisions: MemoryRevision[] = rows.map(({ revision, metadata, edges, assertion, expiresAt, ...row }, i) => {
    const links: Relation[] = JSON.parse(edges);
    const value = JSON.parse(assertion);
    originals.push({ revision, subject: row.subject, learnedAt: row.learnedAt, assertion: value, links,
      ...(expiresAt != null && { expiresAt }),
      ...((value.kind === "quote" || value.kind === "tentative") && { originalAt: row.from }),
      ...JSON.parse(metadata ?? "{}") });
    access.set(i + 1, { links: exact ? [] : links.map(link => ({ ...link, revision: indexes.get(link.revision) ?? 0 })) });
    return { ...row, scope, revision: i + 1, expectedRevision: i, requestId: String(revision), assertion: value };
  });
  const state = { ...createMemory(scope), revisions };
  const selected = new Set<number>();
  let tokens = 0;
  let incomplete = false;
  function expand(root: string) {
    const page = retrieveEvidence({ state, scope, now, access }, { question: request, subject: root });
    if (page.excluded.includes("budget")) incomplete = true;
    for (const entry of page.evidence) {
      if (selected.has(entry.revision)) continue;
      selected.add(entry.revision);
      tokens += Math.ceil(Buffer.byteLength(JSON.stringify(entry)) / 4) + 1;
    }
  }
  expand(subject);
  // Continue the bounded search at explicit citations and prerequisites beyond the first page.
  const pending = new Set(ids);
  function enqueueLinks() {
    for (const index of selected) {
      for (const link of access.get(index)?.links ?? []) {
        const row = originals[link.revision - 1];
        if (row) pending.add(row.revision);
        else incomplete = true;
      }
    }
  }
  enqueueLinks();
  for (const id of pending) {
    const index = indexes.get(id);
    if (!index || selected.has(index)) continue;
    expand(originals[index - 1]!.subject);
    enqueueLinks();
  }
  const evidence = [...selected].map(index => originals[index - 1]!);
  return { evidence, incomplete: incomplete || selected.size !== rows.length || tokens > 2000 ||
    Buffer.byteLength(JSON.stringify(evidence)) > 8000 };
}

export function fitsAfterApproval(input: Resolved, evidence: Citation[], proposed: Citation, now: number) {
  const retained = new Set([proposed.revision]);
  const all = [...evidence.filter(row => row.revision !== input.change?.target), proposed];
  for (const row of all) if (row.subject === input.subject) retained.add(row.revision);
  for (const revision of retained) {
    const row = all.find(entry => entry.revision === revision);
    if (!row) return false;
    for (const link of row.links) retained.add(link.revision);
  }
  if (retained.size > 12) return false;
  const rows = all.filter(row => retained.has(row.revision)).sort((a, b) => a.revision - b.revision)
    .map(({ revision, subject, learnedAt, assertion, links, ...meta }) =>
    ({ revision, subject, learnedAt, from: learnedAt, until: null, assertion: JSON.stringify(assertion),
      edges: JSON.stringify(links), metadata: JSON.stringify(meta) }));
  return !select(rows, input, now, [], false).incomplete;
}
