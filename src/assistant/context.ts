import type { Source, Wake } from "./investigate.ts";

type Evidence = { source: Source; id: string; text: string; version?: number };
type Coverage = Partial<Record<Source, "available" | "empty" | "unavailable">>;
const ignored = new Set(["the", "and", "for", "from", "with", "that", "this", "was", "has", "are", "you", "your",
  "new", "about", "please", "check", "review", "would", "could", "should", "will", "have", "been", "there"]);

function* compoundForms(text: string) {
  const lower = text.toLowerCase().normalize("NFC");
  let previous = "";
  let end = 0;
  for (const match of lower.matchAll(/[\p{L}\p{M}\p{N}]+(?:[-_][\p{L}\p{M}\p{N}]+)*/gu)) {
    const word = match[0];
    const eligible = /^(?:\p{L}\p{M}*){3,}$/u.test(word) && !ignored.has(word);
    if (eligible) {
      const pair = previous && /^\s+$/.test(lower.slice(end, match.index)) ? previous + word : "";
      yield { word, pair };
    }
    previous = eligible ? word : "";
    end = match.index + word.length;
  }
}

function compoundMatcher(query: string) {
  const words = new Set<string>();
  const pairs = new Set<string>();
  for (const { word, pair } of compoundForms(query)) {
    if (pair) pairs.add(pair);
    if (word.length >= 6) words.add(word);
  }
  return (text: string) => {
    if (!words.size && !pairs.size) return false;
    for (const { word, pair } of compoundForms(text)) {
      if (pairs.has(word) || words.has(pair)) return true;
    }
    return false;
  };
}

function terms(text: string) {
  const tokens = text.toLowerCase().match(/[\p{L}\p{N}]+(?:[-_][\p{L}\p{N}]+)*/gu) ?? [];
  return new Set(tokens.filter(word => !ignored.has(word) && (word.length >= 3 || /\d/.test(word))));
}

function reference(word: string) {
  return /\d/.test(word) && /\p{L}/u.test(word);
}

function validId(id: string) {
  return typeof id === "string" && id.length > 0 && id.length <= 256 && id.trim() === id;
}

export function createContext(wake: Wake, check: (source: Source) => void) {
  const coverage: Coverage = {};
  const records = new Map<string, { evidence: Evidence; words: Set<string> }>();
  const reads: Source[] = [];
  if (!validId(wake.trigger.id)) throw Error("invalid trigger");
  const visible = new Set([wake.trigger.id]);
  const seed = wake.trigger.text + " " + (wake.previous ?? "");
  for (const source of ["mail", "calendar", "tasks"] as const) {
    if (!Object.hasOwn(wake.sources, source)) continue;
    check(source);
    reads.push(source);
    const items = wake.sources[source];
    if (items !== null && !Array.isArray(items)) throw Error("invalid snapshot");
    coverage[source] = !items ? "unavailable" : items.length ? "available" : "empty";
    for (const { id, text, version } of items ?? []) {
      if (!validId(id) || visible.has(id) || records.has(id) || typeof text !== "string" || !text.trim() ||
        (version !== undefined && (!Number.isSafeInteger(version) || version < 0))) {
        throw Error("invalid evidence");
      }
      const evidence: Evidence = { source, id, text };
      if (version !== undefined) evidence.version = version;
      records.set(id, { evidence, words: terms(text) });
    }
  }

  function rank(query: Set<string>, exact?: string, explicit = false) {
    const matchesCompound = explicit && exact ? compoundMatcher(exact) : undefined;
    const tokens = [...query];
    const references = tokens.filter(reference);
    const scored = [];
    for (const { evidence, words } of records.values()) {
      const byId = exact === evidence.id;
      const linked = references.some(word => words.has(word) || evidence.id.toLowerCase() === word);
      if (!byId && references.length && !linked && [...words].some(reference)) continue;
      const overlap = tokens.filter(word => words.has(word)).length;
      if (byId || linked || overlap || matchesCompound?.(evidence.text)) {
        scored.push({ evidence, byId, linked, overlap });
      }
    }
    return scored.sort((a, b) => Number(b.byId) - Number(a.byId) || Number(b.linked) - Number(a.linked) ||
      b.overlap - a.overlap);
  }

  function lookup(text: string, expand: boolean) {
    for (const source of reads) check(source);
    const query = terms(text);
    const ranked = rank(query, text.trim(), !expand);
    const matches = ranked.map(item => item.evidence);
    const first = matches[0];
    if (expand && first) {
      const resolved = ranked.filter(item => item.linked).length >= 2;
      const links = new Set([...terms(first.text)].filter(word =>
        reference(word) || (!resolved && !query.has(word) && word.length >= 5 && /^\p{L}+$/u.test(word))));
      if (links.size) matches.push(...rank(links).map(item => item.evidence).filter(item => item.source !== first.source).slice(0, 6));
    }
    const evidence = [...new Set(matches)].slice(0, 6).map(item =>
      item.text.length > 512 ? { ...item, text: item.text.slice(0, 512), truncated: true } : { ...item });
    for (const record of evidence) visible.add(record.id);
    return { coverage: { ...coverage }, evidence };
  }

  return {
    initial: () => lookup(seed, true),
    search(query: string) {
      if (typeof query !== "string" || !query.trim() || query.length > 256) throw Error("invalid query");
      return lookup(query, false);
    },
    read(id: string) {
      const record = records.get(id);
      if (!record || !visible.has(id)) throw Error("unknown evidence");
      check(record.evidence.source);
      return { ...record.evidence };
    },
    ids() {
      for (const source of reads) check(source);
      return [...visible];
    },
    reads: () => [...reads],
  };
}
