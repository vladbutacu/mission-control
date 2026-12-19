export interface ScheduleGrant {
  owner: string;
  revision: number;
  action: "review-private-inbox";
  minMinutes: number;
  expiresAt: number;
  maxRules: number;
  runBudget: number;
}

export function inboxReviewGrant(owner: string, revision: number, minMinutes: number, now: number): ScheduleGrant {
  return { action: "review-private-inbox", owner, revision, minMinutes,
    maxRules: 1, expiresAt: now + 30 * 86400000, runBudget: 60 };
}

type Control = "pause" | "resume" | "remove" | "undo";
type Status = "active" | "paused" | "removed";
type Change = Control | "interval" | "create" | "authorization" | "budget";

interface Rule {
  id: string;
  requestId: string;
  purpose: string;
  intervalMinutes: number;
  grant: ScheduleGrant;
  status: Status;
  revision: number;
  nextRun: number | null;
  history: { change: Change; at: number; status: Status; minutes?: number; firstRun?: number }[];
}

interface Receipt {
  id: string;
  revision: number;
  occurrence: number;
  at: number;
  action: ScheduleGrant["action"];
  grantRevision: number;
}

function bounded(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

function proposal(input: unknown) {
  if (!input || typeof input !== "object" || Object.getPrototypeOf(input) !== Object.prototype ||
      Reflect.ownKeys(input).length !== 2 || !Object.hasOwn(input, "purpose") ||
      !Object.hasOwn(input, "intervalMinutes")) throw new Error("Invalid schedule fields");
  const { purpose, intervalMinutes } = input as Record<string, unknown>;
  if (typeof purpose !== "string" || !purpose.trim() || purpose.length > 160 ||
      !bounded(intervalMinutes, 5, 1440)) throw new Error("Invalid schedule");
  return { purpose: purpose.trim(), intervalMinutes };
}

function allowed(grant: ScheduleGrant | null, owner: string, minutes: number, at: number): grant is ScheduleGrant {
  return !!grant && grant.owner === owner && grant.action === "review-private-inbox" &&
    bounded(grant.revision, 1) && bounded(grant.minMinutes, 5, minutes) &&
    bounded(grant.maxRules, 1, 20) && bounded(grant.runBudget, 1) && bounded(grant.expiresAt, at + 1);
}

function validateReceipts(rules: Rule[], runs: Receipt[]) {
  const byId = new Map(rules.map(rule => [rule.id, rule]));
  const last = new Map<string, number>();
  for (const run of runs) {
    const rule = byId.get(run?.id);
    if (!rule || typeof run.id !== "string" || run.grantRevision !== rule.grant.revision ||
        run.action !== rule.grant.action || !bounded(run.revision, 1, rule.revision) ||
        !bounded(run.occurrence, 0) || !bounded(run.at, run.occurrence, rule.grant.expiresAt - 1)) {
      throw new Error("Invalid stored receipt");
    }
    const activation = rule.history[run.revision - 1];
    const minutes = activation?.minutes ?? rule.intervalMinutes;
    const period = minutes * 60_000;
    const first = activation?.firstRun ?? (activation?.at ?? 0) + period;
    if (!bounded(minutes, 5, 1440) || activation?.status !== "active" || !bounded(activation.at, 0) ||
        !bounded(first, activation.at + 1) || run.occurrence < first || (run.occurrence - first) % period !== 0 ||
        run.at - run.occurrence >= period || run.occurrence <= (last.get(run.id) ?? -1)) {
      throw new Error("Invalid stored receipt");
    }
    last.set(run.id, run.occurrence);
  }
}

function view(rule: Rule) {
  const { nextRun, intervalMinutes, grant } = rule;
  const preview = nextRun === null ? [] : [0, 1, 2]
    .map(step => nextRun + step * intervalMinutes * 60_000)
    .filter(time => time < grant.expiresAt);
  return { ...structuredClone(rule), preview };
}

function revise(rule: Rule, change: Change, status: Status, at: number) {
  rule.status = status;
  rule.revision++;
  rule.nextRun = status === "active" ? at + rule.intervalMinutes * 60_000 : null;
  rule.history.push({ change, at, status });
}

export class SchedulePlugin {
  private readonly owner: string;
  private readonly now: () => number;
  private readonly grant: () => ScheduleGrant | null;
  private readonly rules: Rule[] = [];
  private readonly runs: Receipt[] = [];

  constructor(owner: string, now: () => number, grant: () => ScheduleGrant | null, snapshot?: string) {
    if (!owner.trim()) throw new Error("Missing owner");
    this.owner = owner;
    this.now = now;
    this.grant = grant;
    if (snapshot === undefined) return;
    const state = JSON.parse(snapshot);
    if (state.version !== 1 || state.owner !== owner || !Array.isArray(state.rules) ||
        !Array.isArray(state.runs)) throw new Error("Incompatible schedule snapshot");
    for (const rule of state.rules as Rule[]) {
      proposal({ purpose: rule.purpose, intervalMinutes: rule.intervalMinutes });
      if (!allowed(rule.grant, owner, rule.intervalMinutes, 0) || !Array.isArray(rule.history) ||
          rule.history.length !== rule.revision || rule.history.at(-1)?.status !== rule.status ||
          (rule.status === "active" ? !bounded(rule.nextRun, 0) : rule.nextRun !== null)) {
        throw new Error("Invalid stored schedule");
      }
    }
    validateReceipts(state.rules, state.runs);
    this.rules = state.rules;
    this.runs = state.runs;
  }

  snapshot() {
    return JSON.stringify({ version: 1, owner: this.owner, rules: this.rules, runs: this.runs });
  }

  list() {
    return this.rules.map(view);
  }

  receipts() {
    return structuredClone(this.runs);
  }

  private denialReason(original: ScheduleGrant, minutes: number, at: number, activating: boolean) {
    const current = this.grant();
    if (!allowed(current, this.owner, minutes, at) || !allowed(original, this.owner, minutes, at) ||
        current.revision !== original.revision) return "authorization";
    const count = this.rules.filter(rule => rule.status === "active").length + Number(activating);
    if (count > Math.min(current.maxRules, original.maxRules)) return "authorization";
    const used = this.runs.filter(run => run.grantRevision === original.revision).length;
    return used >= Math.min(current.runBudget, original.runBudget) ? "budget" : null;
  }

  private checkActivation(grant: ScheduleGrant, purpose: string, minutes: number, now: number) {
    if (this.rules.some(rule => rule.status === "active" && rule.purpose === purpose &&
        rule.intervalMinutes === minutes)) throw new Error("Duplicate schedule");
    if (this.denialReason(grant, minutes, now + minutes * 60_000, true)) throw new Error("Schedule outside grant");
  }

  create(requestId: string, input: unknown) {
    const { purpose, intervalMinutes } = proposal(input);
    const now = this.now();
    const grant = this.grant();
    if (!requestId.trim() || !allowed(grant, this.owner, intervalMinutes, now)) throw new Error("Unauthorized");
    const prior = this.rules.find(rule => rule.requestId === requestId);
    if (prior) {
      if (prior.purpose !== purpose || prior.intervalMinutes !== intervalMinutes ||
          prior.grant.revision !== grant.revision) throw new Error("Conflicting retry");
      return view(prior);
    }
    this.checkActivation(grant, purpose, intervalMinutes, now);
    const rule: Rule = {
      id: "schedule-" + (this.rules.length + 1), requestId, purpose, intervalMinutes,
      grant: { ...grant }, status: "active", revision: 0, nextRun: null, history: [],
    };
    revise(rule, "create", "active", now);
    this.rules.push(rule);
    return view(rule);
  }

  control(id: string, revision: number, change: Control) {
    const rule = this.rules.find(item => item.id === id);
    if (!rule || rule.revision !== revision) throw new Error("Stale schedule");
    const now = this.now();
    let status: Status;
    if (change === "undo") status = rule.history.at(-2)?.status ?? "removed";
    else if (change === "pause" && rule.status === "active") status = "paused";
    else if (change === "resume" && rule.status === "paused") status = "active";
    else if (change === "remove" && rule.status !== "removed") status = "removed";
    else throw new Error("Invalid schedule transition");
    if (status === "active") this.checkActivation(rule.grant, rule.purpose, rule.intervalMinutes, now);
    revise(rule, change, status, now);
    return view(rule);
  }

  editInterval(id: string, revision: number, minutes: number, next: number | null) {
    const rule = this.rules.find(item => item.id === id);
    const grant = this.grant();
    const now = this.now();
    if (!rule || rule.revision !== revision || rule.status === "removed" || !bounded(minutes, 5, 1440) ||
        !allowed(grant, this.owner, minutes, 0) || grant.revision !== rule.grant.revision ||
        grant.expiresAt !== rule.grant.expiresAt || grant.runBudget !== rule.grant.runBudget ||
        grant.maxRules !== rule.grant.maxRules) throw Error("Invalid interval change");
    if (rule.status === "active") {
      if (rule.nextRun === null || rule.nextRun <= now || !bounded(next, now + 1, now + minutes * 60_000) ||
          this.denialReason(grant, minutes, next, false) ||
          this.rules.some(other => other !== rule && other.status === "active" &&
            other.purpose === rule.purpose && other.intervalMinutes === minutes)) throw Error("Invalid next run");
    } else if (next !== null) throw Error("Paused schedule");
    // Receipts must remain verifiable against the cadence in effect when they were produced.
    for (const step of rule.history) step.minutes ??= rule.intervalMinutes;
    rule.grant.minMinutes = grant.minMinutes;
    rule.intervalMinutes = minutes;
    rule.revision++;
    rule.nextRun = next;
    rule.history.push({ change: "interval", at: now, status: rule.status, minutes, ...(next !== null && { firstRun: next }) });
  }

  tick(): Receipt[] {
    const now = this.now();
    const start = this.runs.length;
    for (const rule of this.rules) {
      if (rule.nextRun === null) continue;
      const denied = this.denialReason(rule.grant, rule.intervalMinutes, now, false);
      if (denied) {
        revise(rule, denied, "paused", now);
        continue;
      }
      if (now < rule.nextRun) continue;
      const period = rule.intervalMinutes * 60_000;
      const occurrence = now - ((now - rule.nextRun) % period);
      rule.nextRun = occurrence + period;
      if (this.runs.some(run => run.id === rule.id && run.occurrence >= occurrence)) continue;
      this.runs.push({
        id: rule.id, revision: rule.revision, occurrence, at: now,
        action: rule.grant.action, grantRevision: rule.grant.revision,
      });
    }
    for (const rule of this.rules) {
      if (rule.nextRun === null) continue;
      const denied = this.denialReason(rule.grant, rule.intervalMinutes, rule.nextRun, false);
      if (denied) revise(rule, denied, "paused", now);
    }
    return structuredClone(this.runs.slice(start));
  }
}
