import type { PersonalProposal } from "./contract.ts";
import { connectionRequest } from "./memory-link-review.ts";

export function reviewedAnswer(request: string, answer: string, attemptedLink: boolean, proposal?: PersonalProposal) {
  if (proposal && "connection" in proposal && proposal.connection) {
    const verb = proposal.connection.action === "add" ? "add" : "remove";
    return `Review the request to ${verb} this connection. The saved memory stays unchanged.`;
  }
  const needsCard = attemptedLink || !!connectionRequest(request);
  const graph = /\b(?:graph|connections?|relationships?|links? between|unlink)\b/iu;
  const memoryReview = proposal && ["fact", "preference", "follow-up"].includes(proposal.kind);
  const memory = /\bmemor(?:y|ies)\b/iu;
  if (!needsCard && !graph.test(request) && !graph.test(answer) && (memoryReview || (!memory.test(request) && !memory.test(answer)))) return answer;
  const submitted = /\b(?:I|we)(?:['’]ve| have)?\s+(?:just |now )?(?:proposed|submitted|queued|prepared|created)\s+(?!no\b)/iu;
  const pending = /\b(?:proposal|review card) (?:is ready|has been created)|\b(?:awaiting|pending) (?:your )?(?:confirmation|approval)|\bconfirm (?:it |this |the change )?in Sam\b/iu;
  const clarification = /\?\s*$|\b(?:please (?:specify|clarify)|which one|no changes|couldn['’]t|cannot|unable|not found|no matching)\b/iu;
  const review = /^(?:please )?(?:review|confirm|approve) (?:the |this |my )?(?:request|change|proposal|card|removal)\b/iu;
  if (!submitted.test(answer) && !pending.test(answer) && !review.test(answer) &&
      (!needsCard || clarification.test(answer))) return answer;
  return proposal ? "The review card is for a different action. No connection change was proposed."
    : "No review card was created. Your memories and connections are unchanged.";
}
