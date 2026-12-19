import { planReminder } from "./reminder.ts";
import { exact, integer, label, requireValid } from "../../../memory/engine.ts";
import { reviewMailbox } from "../google-sync.ts";
import { coverageLifetime } from "../google-batch.ts";
import type { Resolved } from "./advisory.ts";
import type { Relation } from "./contract.ts";
import type { ReviewContext } from "./follow-up.ts";

type Plan = { eligible: number; grant: number | null; occasion?: { title: string; start: string } };

export async function planReview(ctx: ReviewContext | undefined, input: Resolved, links: Relation[]): Promise<Plan | undefined> {
  const { followUp, assertion, due } = input.change!;
  if (!ctx || !followUp || !due || due.until <= ctx.now || !input.nextStep || !label(input.nextStep) ||
    assertion?.kind !== "commitment" || assertion.status !== "open") throw Error("Invalid follow-up");
  const requires = links.filter(link => link.kind === "requires");
  ctx.validUntil = due.until;
  if (followUp.kind === "prerequisite") {
    const { leadMinutes } = followUp;
    exact(followUp, "kind", ...(leadMinutes !== undefined ? ["leadMinutes"] : []));
    requireValid(requires.length === 1 && (await ctx.tx.all("SELECT 1 FROM reviewed WHERE revision=?",
      [requires[0]!.revision])).length === 1);
    if (leadMinutes === undefined) return;
    const eligible = due.from - leadMinutes * 60000;
    requireValid(integer(leadMinutes) && leadMinutes > 0 && integer(eligible));
    return { eligible, grant: null };
  }
  requireValid(requires.length === 0);
  if (followUp.kind === "reminder") return planReminder(ctx, followUp, due, input.lease);
  if (followUp.kind === "promise") {
    exact(followUp, "kind", "reference", "revision");
    const mailbox = await reviewMailbox(ctx.tx, ctx.slot, input.lease.epoch);
    if (!mailbox?.through || mailbox.status(followUp.reference, followUp.revision) !== "current") {
      throw Error("Unconfirmed mail");
    }
    const through = Date.parse(mailbox.through);
    requireValid(through <= ctx.now && ctx.now < through + coverageLifetime);
    ctx.validUntil = Math.min(due.until, through + coverageLifetime);
    return { eligible: due.from + 1, grant: mailbox.grant };
  }
  exact(followUp, "kind");
  requireValid(followUp.kind === "checkpoint");
  return { eligible: due.from, grant: null };
}
