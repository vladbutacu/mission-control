import { simulatedStart, feedbackState, withdrawal, type AssistantSimulation } from "../../../shared/assistant-simulation.ts";

type Leaf = { id: string; component: "Comparison" | "Preview" | "Timeline" | "List"; refs: string[] };

function exact(value: unknown, ...keys: string[]): boolean {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

// The study profile admits only ASCII tokens without escapes or duplicate keys.
export function validateView({ raw, scope }: Pick<AssistantSimulation, "raw" | "scope">): Leaf[] | null {
  if (typeof raw !== "string" || raw.length > 2048 || !/^[-a-zA-Z0-9._:"{},[\] \t\r\n]+$/.test(raw)) return null;
  let message;
  try {
    message = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!exact(message, "version", "createSurface") || message.version !== "1.0") return null;
  const surface = message.createSurface;
  if (!exact(surface, "surfaceId", "catalogId", "components") ||
      surface.catalogId !== "urn:mission-control:sam:1" || surface.surfaceId !== scope.surfaceId ||
      typeof surface.surfaceId !== "string" || !/^answer[0-9]{1,10}$/.test(surface.surfaceId)) return null;
  const nodes = surface.components;
  if (!Array.isArray(nodes) || nodes.length < 2 || nodes.length > 5) return null;
  const root = nodes.find(node => node?.id === "root");
  if (!exact(root, "id", "component", "children") || root.component !== "Column" ||
      !Array.isArray(root.children) || root.children.length !== nodes.length - 1 ||
      new Set(root.children).size !== root.children.length) return null;

  let index = 0;
  const leaves: Leaf[] = [];
  for (const id of root.children) {
    if (typeof id !== "string" || !/^[a-z][a-z0-9]{0,15}$/.test(id) || id === "root") return null;
    const leaf = nodes.find(node => node?.id === id);
    if (!exact(leaf, "id", "component", "refs") ||
        !["Comparison", "Timeline", "List", "Preview"].includes(leaf.component) ||
        !Array.isArray(leaf.refs) || !leaf.refs.length || leaf.refs.length > 12) return null;
    for (const ref of leaf.refs) {
      if (typeof ref !== "string" || !/^r[0-9]{1,2}$/.test(ref) || ref !== scope.refs[index++]) return null;
    }
    leaves.push(leaf);
  }
  if (index !== scope.refs.length || raw.replace(/\s/g, "").length !== JSON.stringify(message).length) return null;
  return leaves;
}

function text(...values: unknown[]): boolean {
  return values.every(value => typeof value === "string" && value.trim() && value.length <= 4096);
}



function unexpired(value: string): boolean {
  return typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) &&
    Date.parse(value) > simulatedStart;
}

export function current(data: AssistantSimulation | null): data is AssistantSimulation {
  if (data?.version !== 1 || data.authorized !== true || data.mode !== "simulation") return false;
  const { proposal: p, scope, rows, observations } = data;
  if (!p) return false;
  const state = data.feedback === undefined ? "pending" : feedbackState(data.feedback, p, data.simulatedNow);
  if (state === "pending" && data.feedback?.wake?.consumedAt === null) return false;
  if (!state || p.state !== state || p.mode !== "simulation" || !unexpired(p.validUntil) || !Number.isSafeInteger(p.revision) ||
      p.revision < 1 || scope?.revision !== p.revision || !Array.isArray(scope.refs) ||
      !Array.isArray(observations) || observations.length < 2 || observations.length > 11 ||
      !Array.isArray(rows) || !Array.isArray(p.evidence) || p.evidence.length !== observations.length) return false;
  if (state === "withdrawn") {
    return p.revision === withdrawal.revision && p.reason === withdrawal.reason && p.id === "delivery" &&
      observations.length === 2 && observations[1]?.occurrence === withdrawal.occurrence &&
      observations[1].revision === withdrawal.revision && observations[1].source === "calendar" &&
      rows.length === 0 && scope.refs.length === 0 && data.raw === "" && !p.detail && !p.destination &&
      observations.every((o, i) => o?.tombstone === (i === 1) && text(o.start, o.label, o.caption) &&
        o.resource === p.evidence[i]?.resource && o.revision === p.evidence[i]?.revision);
  }
  if (rows.length !== observations.length + 1 || scope.refs.length !== rows.length ||
      scope.refs.some((ref, i) => ref !== `r${i}`) || !Array.isArray(p.consequence) || p.consequence.length !== 2 ||
      !text(p.id, p.title, p.summary, p.brief, p.heading, p.suggestion, p.reason, p.destination, p.from,
        p.detail, p.limit, p.freshness, ...p.consequence)) return false;
  if (new Set(observations.map(o => o?.resource)).size !== observations.length) return false;
  return observations.every((o, i) => o?.tombstone === false &&
    (o.source === "email" || o.source === "calendar") && Number.isSafeInteger(o.revision) && o.revision > 0 &&
    text(o.resource, o.caption, o.label, o.value, o.zone, o.start, o.changedAt) &&
    p.evidence[i]?.resource === o.resource && p.evidence[i]?.revision === o.revision &&
    rows[i]?.label === o.label && rows[i]?.value === o.value) &&
    rows.at(-1)?.label === p.consequence[0] && rows.at(-1)?.value === p.consequence[1];
}
