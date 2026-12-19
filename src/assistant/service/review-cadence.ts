import { inboxReviewGrant, SchedulePlugin, type ScheduleGrant } from "../schedule.ts";
import { requireValid } from "../../memory/engine.ts";
import type { ReviewContext } from "./memory/follow-up.ts";
import type { Source } from "./lifecycle.ts";
import { fingerprint } from "./memory/keys.ts";

import type { CadenceAction, ReviewState } from "./review-options.ts";

type Stored = { epoch: number; serial: number; plugin: string; grant: ScheduleGrant; lastAt: number | null; examined: number };

export async function cadence({ tx, key, slot, now }: ReviewContext, { scope, epoch }: Source) {
  const [record] = await tx.all<{ snapshot: string }>("SELECT snapshot FROM review_cadence WHERE singleton=1");
  const prior: Stored | undefined = record && JSON.parse(record.snapshot);
  if (prior) requireValid(prior.epoch <= epoch && prior.grant.owner === slot && prior.grant.action === "review-private-inbox");
  let grant = prior?.grant ?? null;
  let serial = prior?.serial ?? 0;
  let authorized = prior?.epoch === epoch && prior.grant.expiresAt > now;
  const plugin = new SchedulePlugin(slot, () => now, () => authorized ? grant : null, prior?.plugin);
  let rule = plugin.list().at(-1);
  if (prior) requireValid(!!rule && rule.grant.revision === grant?.revision);
  let lastAt = authorized ? prior!.lastAt : null;
  let examined = authorized ? prior!.examined : 0;
  let changed = false;

  function status(): ReviewState["state"] {
    return authorized && rule && rule.status !== "removed" ? rule.status : "off";
  }
  function bind(ref: string) {
    return fingerprint(key, "schedule", JSON.stringify([epoch, serial, rule?.revision, ref]));
  }
  function view(next: number | null, waiting: boolean): ReviewState {
    const state = status();
    const planned = state === "active" ? rule!.nextRun : null;
    const nextAt = planned !== null && next !== null ? Math.min(next, planned) : planned;
    return {
      ref: bind(JSON.stringify([state, nextAt, lastAt, waiting])), state, account: scope.account,
      minutes: state === "off" ? 1440 : rule!.intervalMinutes, nextAt, lastAt, waiting, examined,
      expiresAt: state === "off" ? null : grant!.expiresAt,
    };
  }
  function change(action: CadenceAction) {
    serial++;
    changed = true;
    if (action === "pause" || action === "remove") {
      rule = plugin.control(rule!.id, rule!.revision, action);
      return;
    }
    const minutes = action === "resume" ? rule!.intervalMinutes : action === "twice" ? 720 : 1440;
    if (rule && rule.status !== "removed") plugin.control(rule.id, rule.revision, "remove");
    grant = inboxReviewGrant(slot, serial, minutes, now);
    authorized = true;
    rule = plugin.create(String(serial), { purpose: "Review confirmed commitments", intervalMinutes: minutes });
  }
  function check() {
    if (status() !== "active") return;
    const [receipt] = plugin.tick();
    rule = plugin.list().at(-1);
    lastAt = now;
    changed = true;
    return receipt?.occurrence;
  }
  async function save(rows: number) {
    if (!changed || !grant) return;
    examined = rows;
    const snapshot: Stored = { epoch, serial, plugin: plugin.snapshot(), grant, lastAt, examined };
    await tx.run("INSERT OR REPLACE INTO review_cadence VALUES(1,?)", [JSON.stringify(snapshot)]);
  }
  return { bind, status, view, change, check, save };
}
