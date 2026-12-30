import type { Discussion } from "../service/discussion.ts";
import type { GoogleConnectors } from "../../connectors/google/index.ts";
import type { PersonalProposal } from "./contract.ts";
import type { PersonalStore } from "./store.ts";
import type { googleActions } from "./google-actions.ts";
import type { createDecisions, Offer } from "./decisions.ts";

export function ticketFollowupReply(input: {
  state: PersonalStore;
  google?: GoogleConnectors;
  actions: ReturnType<typeof googleActions>;
  decisions: ReturnType<typeof createDecisions>;
  notify(): void;
}) {
  return async (discussion: Discussion, origin: string, body: string, valid: () => boolean, guard: () => Promise<boolean>) => {
    if (!origin.startsWith("inbox:")) return false;
    const ref = origin.slice("inbox:".length);
    const advice = (await input.state.read()).advice?.find(row => row.item.ref === ref && row.thread);
    const account = advice?.item.source.provider === "Gmail" ? advice.item.source.account : undefined;
    const source = account && (await input.google?.sources() ?? []).find(row => row.providerId === "gmail" && row.email === account);
    if (!advice?.thread || !source || !valid()) return false;
    let proposal: PersonalProposal | undefined;
    const offer: Offer = candidate => {
      if (proposal) return { error: "A reply is already awaiting review." };
      proposal = candidate;
      return undefined;
    };
    const reply = input.actions.tools([source], offer).find(row => row.name === "propose_gmail_reply");
    if (!reply) return false;
    await reply.execute({ account, thread: advice.thread, body }, AbortSignal.timeout(10000));
    const target = proposal?.kind === "google" && proposal.change.kind === "mail" ? proposal.change.reply : undefined;
    if (!proposal || !target || target.thread !== advice.thread || target.message !== advice.id || !valid()) return false;
    input.decisions.present(discussion.sample, proposal, guard);
    input.notify();
    return true;
  };
}
