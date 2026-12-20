import { createHash, randomUUID } from "node:crypto";
import { memoryKey, type MemoryLink, type MemoryProposal, type MemorySubject, type PersonalRecord } from "./contract.ts";
import { preservesOwner, requestedPair, shortName, sourceConnection } from "./memory-relationship.ts";
import { tool } from "./tools.ts";

function profiles(rows: PersonalRecord[]) {
  const known = new Map<string, MemorySubject>();
  for (const row of rows) {
    if (row.review || row.completed !== undefined) continue;
    for (const { subject, object } of row.links ?? []) {
      known.set(subject.id, subject);
      known.set(object.id, object);
    }
  }
  return known;
}

function conflicts(known: Map<string, MemorySubject>, profile: MemorySubject, text: string) {
  const name = memoryKey(profile.name);
  const qualified = name !== shortName(name) && mentions(text, name);
  return [...known.values()].some(other => other.id !== profile.id &&
    (qualified ? memoryKey(other.name) === name : shortName(other.name) === shortName(name)));
}

function identifies(row: PersonalRecord, profile: MemorySubject) {
  const matching = [...profiles([row]).values()].filter(item => shortName(item.name) === shortName(profile.name));
  return matching.length === 1 && matching[0]!.id === profile.id;
}

function mentions(text: string, name: string) {
  const source = memoryKey(text);
  const label = memoryKey(name);
  if (!label) return false;
  const word = /[\p{L}\p{M}\p{N}]/u;
  for (let i = source.indexOf(label); i >= 0; i = source.indexOf(label, i + 1)) {
    if (!word.test(source[i - 1] ?? "") && !word.test(source[i + label.length] ?? "")) return true;
  }
  return false;
}

export function linkSnapshot(row: PersonalRecord) {
  return JSON.stringify([row.links ?? [], !!row.unlinked, !!row.reviewedLinks]);
}

export function linkVersion(row: PersonalRecord) {
  return createHash("sha256").update(linkSnapshot(row)).digest("hex");
}

function sameLink(a: MemoryLink, b: MemoryLink) {
  return a.subject.id === b.subject.id && a.object.id === b.object.id && memoryKey(a.relation) === memoryKey(b.relation);
}

export function linkTool(rows: PersonalRecord[], consulted: Set<string>, propose: (draft: MemoryProposal) => object) {
  return tool("propose_memory_link", "Preview adding or removing one directed relationship on a confirmed memory read this turn. Only add relationships explicitly supported by this source. Nothing changes until confirmed.",
    { action: "add or remove", ref: "Source ref from read_memory", subject: "Existing profile ID or exact new name from source",
      relation: "Short directed relationship label", object: "Existing profile ID or exact new name from source" },
    ["action", "ref", "subject", "relation", "object"], async args => {
      const row = rows.find(item => item.ref === args["ref"] && consulted.has(item.ref) && !item.review);
      if (!row) return { error: "Read a current source with read_memory first." };
      const action = args["action"];
      const relation = String(args["relation"]).trim();
      if ((action !== "add" && action !== "remove") || !relation || relation.length > 128 || /\p{Cc}/u.test(relation)) {
        return { error: "Specify add or remove and a short relationship." };
      }
      const known = profiles(rows);
      const seen = profiles(rows.filter(item => consulted.has(item.ref)));
      const created: string[] = [];
      function resolve(value: string) {
        const profile = seen.get(value);
        if (profile) return profile;
        const name = value.trim();
        if (action !== "add" || !name || !row?.text.includes(name)) return;
        if (conflicts(known, { id: "", name }, row.text)) return;
        const id = randomUUID();
        created.push(id);
        return { id, name };
      }
      const subject = resolve(String(args["subject"]));
      const object = resolve(String(args["object"]));
      if (!subject || !object || subject.id === object.id || (created.length === 2 && memoryKey(subject.name) === memoryKey(object.name))) {
        return { error: "Read existing profile IDs first. Use exact source text for distinct new profiles." };
      }
      const link = { subject, relation, object };
      const existing = row.links?.find(item => sameLink(item, link));
      if (action === "remove" && !existing) return { error: "This source has no such link." };
      if (action === "add") {
        if (!preservesOwner(row.text, link)) return { error: "Keep the full possessive relationship from the source." };
        if (existing) return { error: "This source already has this link." };
        if (![subject, object].every(item => mentions(row.text, item.name) ||
          (seen.has(item.id) && mentions(row.text, shortName(item.name))))) {
          return { error: "Both names must appear in this source." };
        }
      }
      const context = [];
      for (const { id, name } of [subject, object]) {
        const profile = { id, name };
        if (!conflicts(known, profile, row.text)) continue;
        const anchor = rows.find(item => consulted.has(item.ref) && identifies(item, profile));
        if (!anchor || !identifies(row, profile)) {
          return { error: "Ask which profile is intended and read a source that distinguishes it." };
        }
        context.push({ id, name, text: anchor.text, ref: anchor.ref });
      }
      return propose({ ref: randomUUID(), kind: row.kind, text: row.text,
        connection: { action, source: row.ref, link: existing ?? link, snapshot: linkSnapshot(row), created, context } });
    });
}

export function saveConnection(rows: PersonalRecord[], proposal: MemoryProposal) {
  const change = proposal.connection!;
  const row = rows.find(item => item.ref === change.source);
  if (!row || row.review || row.completed !== undefined || row.kind !== proposal.kind ||
      row.text !== proposal.text || linkSnapshot(row) !== change.snapshot) return false;
  const known = profiles(rows);
  for (const item of [change.link.subject, change.link.object]) {
    if (change.created.includes(item.id)) {
      if (conflicts(known, item, row.text)) return false;
    } else {
      if (known.get(item.id)?.name !== item.name) return false;
      const anchor = change.context?.find(entry => entry.id === item.id);
      if (anchor && !rows.some(source => source.ref === anchor.ref && source.text === anchor.text &&
        identifies(source, item))) return false;
      if (!anchor && conflicts(known, item, row.text)) return false;
    }
  }
  const links = row.links ?? [];
  row.links = change.action === "add" ? [...links, change.link] : links.filter(item => !sameLink(item, change.link));
  row.reviewedLinks = true;
  delete row.unlinked;
  return true;
}

export function connectionRequest(request: string) {
  const text = memoryKey(request).replace(/^(?:please |(?:can|could|would) you (?:please )?)/u, "");
  const verb = /^(add|connect|link|remove|delete|disconnect|unlink)\b/u.exec(text)?.[1];
  if (!verb) return;
  if (verb === "link" && !/\bmemory graph\b/u.test(text) &&
      /\b(?:articles?|citations?|docs?|documentation|guides?|sources?|urls?|websites?)\b|https?:\/\//u.test(text)) return;
  const pair = /^(?:connect|disconnect|link|unlink) (?!to\b).+ (?:to|from|with|and) .+/u.test(text);
  if (!pair &&
      !/\b(?:connections?|relationships?|links? between|(?:graph|memory) links?)\b/u.test(text)) return;
  return { text, verb };
}

export function directConnection(request: string, rows: PersonalRecord[]) {
  const change = connectionRequest(request);
  if (!change) return;
  const { text, verb } = change;
  if (/\b(?:don't|don’t|do not|unless|instead|except|if|or)\b/u.test(text)) return;
  const active = rows.filter(row => !row.review && row.completed === undefined);
  const named = [...profiles(active).values()].filter(item => mentions(text, shortName(item.name)));
  if (named.length !== 2) return;
  const [a, b] = named;
  if (!a || !b || shortName(a.name) === shortName(b.name)) return;
  const pair = (link: MemoryLink) => (link.subject.id === a.id && link.object.id === b.id) ||
    (link.subject.id === b.id && link.object.id === a.id);
  const action = /^(?:remove|delete|disconnect|unlink)$/u.test(verb) ? "remove" : "add";
  const existing = active.flatMap(row => (row.links ?? []).filter(pair).map(link => ({ row, link })));
  if (action === "add" && existing.length) return;
  const candidates = action === "remove" ? existing : active.flatMap(row => {
    const link = sourceConnection(row, a, b);
    return link ? [{ row, link }] : [];
  });
  if (candidates.length !== 1) return;
  const { row, link } = candidates[0]!;
  const arrow = [link.subject.name, link.relation, link.object.name].map(memoryKey).join(" → ");
  const explicit = text.replace(/^(?:add|remove) (?:the )?(?:direct )?connection /u, "").replace(/[.!?]$/u, "");
  if (!requestedPair(text, row, link) && explicit !== arrow) return;
  return { action, ref: row.ref, subject: link.subject.id, relation: link.relation, object: link.object.id };
}
