import type { HarnessTask } from "../types.ts";

/** The reviewer receives the ticket without the author’s resumable session. */
export function freshReviewTask(task: HarnessTask): HarnessTask {
  const {
    agentSessionRoute: _route, agentSessionId: _id, agentSessionAgent: _agent, agentSessionModelPool: _pool,
    agentSessionConversation: _conversation, agentSessionStableHash: _hash, ...fresh
  } = task;
  return fresh;
}
