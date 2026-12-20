import { memoryKey, type MemoryLink, type MemorySubject, type PersonalRecord } from "./contract.ts";

export function shortName(name: string) {
  return memoryKey(name).replace(/ \([^()]+\)$/u, "");
}

function between(text: string, subject: MemorySubject, object: MemorySubject, whole = false) {
  const fact = memoryKey(text).replace(/[.!]$/u, "");
  const start = fact.startsWith(memoryKey(subject.name)) ? memoryKey(subject.name) : shortName(subject.name);
  if (!start || !fact.startsWith(start)) return;
  const rest = fact.slice(start.length);
  for (const end of [memoryKey(object.name), shortName(object.name)]) {
    const index = rest.lastIndexOf(" " + end);
    if (!end || index < 1) continue;
    const suffix = rest.slice(index + end.length + 1);
    if (/^[\p{L}\p{M}\p{N}]/u.test(suffix)) continue;
    if (whole && suffix) continue;
    const phrase = rest.slice(0, index);
    if (/^(?:['’]s)? [\p{L}\p{M}’' -]+$/u.test(phrase)) return phrase;
  }
}

export function preservesOwner(text: string, link: MemoryLink) {
  const forward = between(text, link.subject, link.object);
  if (forward?.match(/^['’]s /u)) return memoryKey(link.relation) === forward.slice(3);
  return !between(text, link.object, link.subject)?.match(/^['’]s /u);
}

export function sourceConnection(row: PersonalRecord, a: MemorySubject, b: MemorySubject) {
  for (const [subject, object] of [[a, b], [b, a]] as const) {
    const phrase = between(row.text, subject, object, true);
    if (!phrase) continue;
    const relation = phrase.replace(/^['’]s/u, "").trim();
    if (!relation || relation.length > 128 || /\b(?:not|never|may|might|if|or|and|no longer)\b|n['’]t\b/u.test(relation)) continue;
    return { subject, relation, object };
  }
}

export function requestedPair(text: string, row: PersonalRecord, link: MemoryLink) {
  const { subject: a, object: b } = link;
  const request = text.replace(/[?.!]$/u, "").replace(/\. (?:keep the saved memory|reuse the existing profiles)$/u, "");
  for (const [first, second] of [[a, b], [b, a]] as const) {
    const left = shortName(first.name);
    const right = shortName(second.name);
    const pair = request.replace(/^(?:add|remove|delete) (?:only )?(?:the |a )?(?:direct )?(?:memory )?(?:graph )?(?:link|connection|relationship) between /u, "");
    if (pair !== request && pair === left + " and " + right) return true;
    const target = request.replace(/^(?:connect|link|disconnect|unlink) /u, "");
    if (target === request) continue;
    const names = [left + " to " + right, left + " with " + right, left + " from " + right];
    for (const name of names) {
      if (!target.startsWith(name)) continue;
      const tail = target.slice(name.length).replace(/^ in (?:my |the )?(?:memory )?graph/u, "");
      if (!tail) return true;
      const phrase = between(row.text, first, second, true);
      if (!phrase || !/ lives? (?:at|in)$/u.test(phrase)) continue;
      const owner = left + phrase.replace(/ (?:at|in)$/u, "");
      if (tail.replaceAll("’", "'") === " using the saved fact about where " + owner.replaceAll("’", "'")) return true;
    }
  }
  return false;
}
