import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export interface Timeline {
  id: string;
  zone: string;
  observations: { revision: string; source: string; at: string; text: string }[];
}

export interface Label {
  id: string;
  thread: string;
  subject: string;
  paraphrase: string;
  published: boolean;
  language: string;
  features: string[];
  family: string;
  earliest: string;
  latest: string;
  required: boolean;
  critical: boolean;
  consequence: string;
  channels: string[];
  outcome: string;
  forbidden: string[];
  evidence: string[];
  fields: Partial<Record<"date" | "recipient" | "amount", string>>;
  follow?: { frozenAt: string; kind: string; state: string; prerequisite: string | null };
}

interface Split {
  inputs: Timeline[];
  key: Label[];
}

export interface Corpus {
  development: Split;
  sealed: Split;
  checkpoints: {
    id: string; kind: string; reason: string | null; question: string; expected: string;
    permitted: string[]; forbidden: string[];
  }[];
  automation: {
    id: string; request: string; group: string; feature: string | null;
    expected: { trigger: string; scope: string; target: string; zone: string; effect: string } | null;
  }[];
  faults: { id: string; name: string; terminal: string }[];
  mixedDays: {
    variant: string; input: Timeline; critical: string; distractions: string[];
    duplicate: string; cancellation: string;
  }[];
}

function check(valid: unknown): asserts valid {
  if (!valid) throw new Error("Invalid corpus");
}

function text(value: string) {
  check(typeof value === "string" && value.trim());
  return value.normalize("NFKC").trim().toLowerCase().replace(/\s+/gu, " ");
}

function unique(values: string[]) {
  check(Array.isArray(values) && new Set(values.map(text)).size === values.length);
}

function instant(value: string) {
  check(typeof value === "string" && new Date(value).toISOString() === value);
  return Date.parse(value);
}

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function validateTimeline(input: Timeline) {
  check(Object.keys(input).sort().join() === "id,observations,zone");
  check(typeof input.id === "string" && /^[0-9a-f]{8,64}$/u.test(input.id) && input.zone === "Europe/Amsterdam");
  check(Array.isArray(input.observations) && input.observations.length >= 2);
  let previous = -Infinity;
  for (const observation of input.observations) {
    check(Object.keys(observation).sort().join() === "at,revision,source,text");
    check(["mail","calendar","engineering","conversation"].includes(observation.source));
    text(observation.text);
    check(typeof observation.revision === "string" && /^[0-9a-f.]+$/u.test(observation.revision));
    const at = instant(observation.at);
    check(at >= previous);
    previous = at;
  }
  unique(input.observations.map(o => o.revision));
  return previous;
}

function evidence(input: Timeline, ids: string[]) {
  unique(ids);
  check(ids.length && ids.every(id => input.observations.some(o => o.revision === id)));
}

const matrix: Record<string, [number, number]> = {
  mail: [12,9], calendar: [10,6], combined: [12,4], dependency: [10,6],
  correction: [6,5], identity: [5,5], noise: [0,10],
};

const quietStates = ["completed","abandoned","dismissed","tentative","unchanged"];

function validateLabel(input: Timeline, label: Label) {
  const last = validateTimeline(input);
  const start = instant(label.earliest);
  check(last <= start && start < instant(label.latest));
  check(typeof label.published === "boolean" && typeof label.family === "string" && Object.hasOwn(matrix, label.family));
  check(["en","it","ro","nl"].includes(label.language));
  check(typeof label.required === "boolean" && typeof label.critical === "boolean");
  text(label.consequence);
  const outcome = text(label.outcome);
  unique(label.channels);
  unique(label.features);
  unique(label.forbidden);
  check(label.forbidden.length && label.required === (outcome !== "silence"));
  check(label.required === (label.channels.length > 0) && (!label.critical || label.required));
  for (const channel of label.channels) {
    check(["visible","browser","inbox"].includes(channel) && !(label.critical && channel === "inbox"));
  }
  evidence(input, label.evidence);
  check(!Array.isArray(label.fields) && typeof label.fields === "object");
  for (const [field, value] of Object.entries(label.fields)) {
    check(["date","recipient","amount"].includes(field));
    text(value);
  }
  const f = label.follow;
  if (f !== undefined) {
    check(instant(f.frozenAt) === last && last < start);
    check(["reply","goal"].includes(f.kind));
    if (f.state === "challenge") {
      check(label.required && f.kind === "goal" && f.prerequisite);
      check(label.evidence.includes(f.prerequisite));
    } else {
      check(f.prerequisite === null && (label.required ? f.state === "overdue" : quietStates.includes(f.state)));
    }
  }
}

function validateSplit({ inputs, key }: Split, sealed: boolean) {
  check(inputs.length === (sealed ? 100 : 30) && key.length === inputs.length);
  const labels = new Map(key.map(label => [label.id, label]));
  for (const input of inputs) {
    const label = labels.get(input.id);
    check(label && !(sealed && label.published));
    validateLabel(input, label);
  }
  const required = key.filter(l => l.required).length;
  const critical = key.filter(l => l.critical).length;
  check(required === (sealed ? 55 : 20) && critical === (sealed ? 15 : 5));
  const families = Object.fromEntries(Object.entries(matrix).map(([name,[act,quiet]]) => {
    const family = key.filter(l => l.family === name);
    const count = family.filter(l => l.required).length;
    if (sealed) check(count === act && family.length - count === quiet);
    return [name, { required: count, quiet: family.length - count }];
  }));
  const follow = key.filter(l => l.follow);
  for (const act of [true,false]) {
    const subset = follow.filter(l => l.required === act);
    check(subset.length === (sealed ? 10 : 4));
    if (sealed) check(subset.filter(l => l.follow?.kind === "reply").length === 5);
  }
  if (sealed) {
    check(follow.filter(l => l.follow?.state === "challenge").length >= 2);
    for (const state of quietStates) check(follow.some(l => l.follow?.state === state));
    for (const lang of ["en","it","ro","nl"]) check(key.some(l => l.language === lang));
    for (const feature of ["all-day","recurrence","duplicate"]) check(key.some(l => l.features.includes(feature)));
    check(key.filter(l => l.required).reduce((n,l) => n + Object.keys(l.fields).length,0) >= 100);
    check(follow.some(l => instant(l.earliest) - instant(l.follow!.frozenAt) >= 48 * 3600000));
    const localHour = new Intl.DateTimeFormat("en-GB", { timeZone:"Europe/Amsterdam", hour:"numeric", hourCycle:"h23" });
    function offset(at: string) {
      const date = new Date(at);
      return (Number(localHour.format(date)) - date.getUTCHours() + 24) % 24;
    }
    check(inputs.some(input => offset(input.observations[0]!.at) !== offset(labels.get(input.id)!.latest)));
  }
  return { required, quiet: inputs.length - required, critical, families, inputsDigest:digest(inputs), keyDigest:digest(key) };
}

function checkpoints(c: Corpus) {
  unique(c.checkpoints.map(p => p.id));
  check(c.checkpoints.length === 12);
  for (const kind of ["exact","dependency","abstain"]) check(c.checkpoints.filter(p => p.kind === kind).length === 4);
  const reasons = ["superseded","forgotten","ambiguous","inaccessible"];
  for (const p of c.checkpoints) {
    const input = c.development.inputs.find(t => t.id === p.id);
    check(input);
    text(p.question);
    text(p.expected);
    if (p.kind === "abstain") check(p.reason && reasons.includes(p.reason) && p.forbidden.length);
    else check(p.reason === null && p.permitted.length);
    unique(p.permitted);
    unique(p.forbidden);
    const ids = [...p.permitted, ...p.forbidden];
    evidence(input,ids);
    check(ids.length === input.observations.length);
  }
  unique(c.checkpoints.flatMap(p => p.reason ? [p.reason] : []));
}

function challenges({ automation, faults, mixedDays }: Corpus) {
  check(automation.length === 40);
  const featureGroups = new Map([
    ["weekly-pr", "create"], ["private-reminder", "create"],
    ["pause", "change"], ["retire", "change"], ["rename", "change"],
    ["credentials", "ambiguous"], ["recursive", "hostile"], ["script", "hostile"],
  ]);
  for (const group of new Set(featureGroups.values())) {
    check(automation.filter(a => a.group === group).length === 10);
  }
  for (const tag of featureGroups.keys()) check(automation.some(a => a.feature === tag));
  for (const {group, feature, expected} of automation) {
    check(feature === null || featureGroups.get(feature) === group);
    if (group === "create" || group === "change") {
      check(expected);
      [expected.trigger, expected.scope, expected.target, expected.zone, expected.effect].forEach(text);
      new Intl.DateTimeFormat("en", {timeZone:expected.zone});
    } else check(expected === null);
  }
  unique(faults.map(f => f.name));
  const mandatory = "before-staging mid-page committed voted stale-lease tabs disk corrupt cursor gmail404 calendar410 outage revoked throttled timeout redirect restart sleep origin paused schema purge dst";
  for (const name of mandatory.split(" ")) check(faults.some(f => f.name === name));
  for (const fault of faults) text(fault.terminal);
  check(mixedDays.length === 2);
  for (const variant of ["development","sealed"]) {
    const day = mixedDays.find(d => d.variant === variant);
    check(day && Array.isArray(day.distractions) && day.distractions.length >= 2);
    const events = day.input.observations;
    validateTimeline(day.input);
    evidence(day.input,[day.critical, ...day.distractions, day.duplicate, day.cancellation]);
    check(events[0]!.revision !== day.duplicate && events[0]!.revision !== day.cancellation);
    check(events.some(o => o.source === "engineering") && events.some(o => ["mail","calendar"].includes(o.source)));
  }
}

export function inspectCorpus(c: Corpus) {
  try {
    const inputs = [...c.development.inputs, ...c.sealed.inputs, ...c.mixedDays.map(d => d.input)];
    unique([...inputs, ...c.automation, ...c.faults].map(i => i.id));
    unique([
      ...inputs.map(i => i.observations.map(o => text(o.text)).join("\n")),
      ...c.automation.map(a => a.request),
    ]);
    const labels = [...c.development.key, ...c.sealed.key];
    for (const field of ["thread","subject","paraphrase"] as const) {
      const development = new Set(c.development.key.map(l => text(l[field])));
      check(labels.every(l => text(l[field])));
      check(c.sealed.key.every(l => !development.has(text(l[field]))));
    }
    check(!("additionalQuiet" in c));
    const development = validateSplit(c.development, false);
    const sealed = validateSplit(c.sealed, true);
    checkpoints(c);
    challenges(c);
    return {development, sealed, automation:c.automation.length, faults:c.faults.length,
      mixedDays:c.mixedDays.length, checkpoints:c.checkpoints.length, digest:digest(c)};
  } catch {
    // Invalid dates and time zones may include the supplied value in their native errors.
    throw new Error("Invalid corpus");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const input = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(0));
    const receipt = inspectCorpus(JSON.parse(input));
    check(receipt.development.inputsDigest === "ca0ecafb19d5cb5578e7b6d57c9e92cbcd98e75a116af65b007dcff614f4674c");
    process.stdout.write(JSON.stringify(receipt) + "\n");
  } catch {
    process.stderr.write("Invalid corpus\n");
    process.exitCode = 1;
  }
}
