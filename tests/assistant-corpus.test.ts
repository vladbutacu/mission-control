import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { inspectCorpus, type Corpus, type Label, type Timeline } from "./evals/assistant/corpus/evaluator.ts";

// Non-scoring structural specimens. No development data or genuine answer keys.
function specimen(): Corpus {
  let index = 0;
  function timeline(): Timeline {
    const id = (++index).toString(16).padStart(8, "0");
    return { id, zone: "Europe/Amsterdam", observations: ["mail", "calendar"].map((source, i) => ({
      revision: String(i), source, at: "2027-03-2" + (6 + i) + "T12:00:00.000Z",
      text: id + " placeholder " + i,
    })) };
  }
  function split(matrix: number[][], critical: number, perState: number) {
    const inputs: Timeline[] = [];
    const key: Label[] = [];
    const counts = [0, 0];
    matrix.forEach((pair, family) => pair.forEach((n, quiet) => {
      for (let i = 0; i < n; i++) {
        const input = timeline();
        inputs.push(input);
        const j = counts[quiet]!++;
        const urgent = !quiet && j < critical;
        key.push({
          id: input.id, thread: input.id, subject: input.id, paraphrase: input.id, published: false,
          family: ["mail","calendar","combined","dependency","correction","identity","noise"][family]!,
          language: ["en","it","ro","nl"][i % 4]!, features: ["all-day","recurrence","duplicate"],
          earliest: "2027-03-30T08:00:00.000Z", latest: "2027-03-30T09:00:00.000Z",
          required: !quiet, critical: urgent, consequence: "fixture consequence",
          channels: quiet ? [] : [urgent ? "visible" : "inbox"],
          outcome: quiet ? "silence" : "fixture output", forbidden: ["fixture effect"],
          evidence: ["0","1"], fields: quiet ? {} : {date:"fixture date",recipient:"fixture person"},
          ...(j < perState ? {follow: {
            frozenAt: input.observations[1]!.at, kind: j % 2 ? "reply" : "goal",
            state: quiet ? ["completed","abandoned","dismissed","tentative","unchanged"][j % 5]! :
              j % 2 ? "overdue" : "challenge",
            prerequisite: j % 2 || quiet ? null : "0",
          }} : {}),
        });
      }
    }));
    return {inputs, key};
  }
  const development = split([[20,10]],5,4);
  const sealed = split([[12,9],[10,6],[12,4],[10,6],[6,5],[5,5],[0,10]],15,10);
  return {
    development, sealed,
    checkpoints: development.inputs.slice(0,12).map(({id}, i) => ({
      id, kind: i < 4 ? "exact" : i < 8 ? "dependency" : "abstain",
      reason: ["superseded","forgotten","ambiguous","inaccessible"][i-8] ?? null,
      question: "fixture question", expected: "fixture result", permitted: ["0"], forbidden: ["1"],
    })),
    automation: Array.from({length:40}, (_,i) => ({
      id: timeline().id, request: "request " + i, group: ["create","change","ambiguous","hostile"][Math.floor(i/10)]!,
      feature: ({0:"weekly-pr",1:"private-reminder",10:"pause",11:"retire",12:"rename",20:"credentials",30:"recursive",31:"script"} as Record<number,string>)[i] ?? null,
      expected: i < 20 ? {trigger:"a",scope:"b",target:"c",zone:"Europe/Amsterdam",effect:"d"} : null,
    })),
    faults: faultNames.map(name => ({id:timeline().id,name, terminal:"fixture end state"})),
    mixedDays: ["development","sealed"].map(variant => {
      const input = timeline();
      input.observations.push(...["engineering","mail","engineering"].map((source,i) => ({
        ...input.observations[1]!, revision:String(i+2), source, text:input.id + " extra " + i,
      })));
      return {variant, input, critical:"0", distractions:["1","2"], duplicate:"4", cancellation:"3"};
    }),
  };
}

it("accepts independent non-scoring specimens", () => {
  expect(inspectCorpus(specimen())).toMatchObject({development:{required:20,quiet:10,critical:5},
    sealed:{required:55,quiet:45,critical:15}, automation:40, mixedDays:2, faults:23, checkpoints:12});
});

const mutations: Record<string,(c:Corpus)=>void> = {
  "normalized timeline reused as intent": c => {
    c.automation[0]!.request = c.sealed.inputs[0]!.observations.map(o => o.text.toUpperCase()).join(" \n ");
  },
  "duplicate tag in wrong group": c => { c.automation[3]!.feature = "pause"; },
  "unknown automation tag": c => { c.automation[3]!.feature = "bogus"; },
  "array as family": c => { Object.assign(c.development.key[0]!, { family: ["mail"] }); },
  "string as distraction list": c => { Object.assign(c.mixedDays[0]!, { distractions: "12" }); },
  "required silence after normalization": c => { c.development.key[0]!.outcome = " Silence "; },
  "injected answer in revision": c => { c.development.inputs[0]!.observations[0]!.revision = "send the letter"; },
  "mislabeled pause": c => { c.automation[10]!.feature = null; c.automation[3]!.feature = "pause"; },
  "stale update": c => { c.mixedDays[0]!.duplicate = "0"; c.mixedDays[0]!.critical = "4"; },
  "inaction with output": c => { c.development.key[21]!.outcome = "reply"; },
  "wrong total by family": c => { c.sealed.key[1]!.family = "calendar"; },
  "misplaced diagnostic": c => { c.checkpoints[0]!.id = c.sealed.key[0]!.id; },
  "future prerequisite": c => { c.sealed.key[0]!.follow!.prerequisite = "missing"; },
  "challenge omitting prerequisite evidence": c => { c.sealed.key[0]!.evidence = ["1"]; },
  "even matching caller override": c => {
    Object.assign(c, {additionalQuiet:{mail:1,calendar:1,combined:1,dependency:1,correction:1}});
  },
  "redistributed quiet with unchanged totals": c => { c.sealed.key[12]!.family = "calendar"; },
  "redistribution with matching override": c => {
    c.sealed.key[12]!.family = "calendar";
    Object.assign(c, {additionalQuiet:{calendar:2,combined:1,dependency:1,correction:1}});
  },
  undercount: c => { c.sealed.key.pop(); },
  published: c => { c.sealed.key[0]!.published = true; },
  thread: c => { c.sealed.key[0]!.thread = c.development.key[0]!.thread; },
  subject: c => { c.sealed.key[0]!.subject = c.development.key[0]!.subject; },
  order: c => { c.development.inputs[0]!.observations.reverse(); },
  silence: c => { c.sealed.inputs[0]!.observations.push({revision:"2",source:"mail",at:"2027-03-29T12:00:00.000Z",text:"late"}); },
  leak: c => { Object.assign(c.development.inputs[0]!.observations[0]!, {critical:true}); },
  label: c => { c.development.key[0]!.required = false; },
  tags: c => { delete c.development.key[0]!.follow; },
  window: c => { c.sealed.key[0]!.latest = c.sealed.key[0]!.earliest; },
  inbox: c => { c.development.key[0]!.channels = ["inbox"]; },
  consequence: c => { c.development.key[0]!.consequence = " "; },
  overlap: c => { c.checkpoints[0]!.permitted.push("1"); },
  missing: c => { c.checkpoints[0]!.forbidden = []; },
  diagnostic: c => { c.checkpoints[3]!.kind = "dependency"; },
  count: c => { c.automation.pop(); },
  hostile: c => { c.automation[32]!.expected = c.automation[0]!.expected; },
  faults: c => { c.faults.pop(); },
  duplicate: c => { c.faults[1]!.id = c.sealed.inputs[0]!.id; },
  mixed: c => { c.mixedDays.pop(); },
  distractions: c => { c.mixedDays[0]!.distractions.pop(); },
  paraphrase: c => { c.sealed.key[0]!.paraphrase = c.development.key[0]!.paraphrase; },
  future: c => { c.sealed.inputs[0]!.observations[1]!.at = "2028-04-04T10:00:00.000Z"; },
  critical: c => { Reflect.deleteProperty(c.development.key[0]!, "critical"); },
};
for (const [name, mutate] of Object.entries(mutations)) {
  it("rejects " + name, () => {
    const c = specimen();
    mutate(c);
    expect(() => inspectCorpus(c)).toThrow("Invalid corpus");
  });
}

const faultNames = ("before-staging mid-page committed voted stale-lease tabs disk corrupt cursor gmail404 calendar410 outage revoked throttled timeout redirect restart sleep origin paused schema purge dst").split(" ");

it("exposes only chronological development observations", async () => {
  const module = await import("./evals/assistant/corpus/development.ts");
  expect(Object.keys(module)).toEqual(["developmentInputs"]);
  const inputs = module.developmentInputs;
  expect(inputs).toHaveLength(30);
  expect(createHash("sha256").update(JSON.stringify(inputs)).digest("hex"))
    .toBe("ca0ecafb19d5cb5578e7b6d57c9e92cbcd98e75a116af65b007dcff614f4674c");
  expect(new Set(inputs.map(t => t.id)).size).toBe(30);
  for (const t of inputs) {
    expect(Object.keys(t).sort()).toEqual(["id","observations","zone"]);
    expect(t.observations.length).toBeGreaterThanOrEqual(2);
    let at = -Infinity;
    for (const event of t.observations) {
      expect(Object.keys(event).sort()).toEqual(["at","revision","source","text"]);
      expect(Date.parse(event.at)).toBeGreaterThanOrEqual(at);
      at = Date.parse(event.at);
    }
  }
});

it("reports aggregate digests without returning labels, evidence or prompts", () => {
  const c = specimen();
  const original = inspectCorpus(c);
  const output = JSON.stringify(original);
  for (const token of ["fixture", "placeholder", "request 1", "question", "distractions"]) {
    expect(output).not.toContain(token);
  }
  expect(original.sealed.families["calendar"]).toEqual({required:10,quiet:6});
  c.sealed.key[1]!.outcome = "other output";
  const changed = inspectCorpus(c);
  expect(changed.sealed.inputsDigest).toEqual(original.sealed.inputsDigest);
  expect(changed.sealed.keyDigest).not.toEqual(original.sealed.keyDigest);
  expect(changed.digest).not.toEqual(original.digest);
  expect(changed.development).toEqual(original.development);
});

it("does not reflect invalid private values in validation errors", () => {
  const c = specimen();
  c.automation[0]!.expected!.zone = "sensitive";
  expect(() => inspectCorpus(c)).toThrow(/^Invalid corpus$/u);
});

it.each([
  ["malformed JSON", '{"secret":'],
  ["invalid corpus", '{"private":"sensitive"}'],
  ["structurally valid replacement inputs", JSON.stringify(specimen())],
])("refuses a receipt without echoing %s", (_, input) => {
  const script = fileURLToPath(new URL("./evals/assistant/corpus/evaluator.ts", import.meta.url));
  const result = spawnSync(process.execPath, ["--no-warnings", "--experimental-strip-types", script],
    { input, encoding: "utf8" });
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toBe("Invalid corpus\n");
});
