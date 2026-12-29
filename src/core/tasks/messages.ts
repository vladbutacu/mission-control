import crypto from "node:crypto";
import { captureFromOperatorMessage } from "../../memory/auto-capture.ts";
import { requireAttachments } from "../attachments/store.ts";
import {
  taskMessagesScope,
  taskScopes
} from "../infra/state-bus.ts";
import type { HarnessMessage } from "../types.ts";
import { updateTask } from "./store.ts";
import { TaskAttemptConflict } from "./errors.ts";

export async function addTaskMessage(
  root: string,
  taskId: string,
  input: Pick<HarnessMessage, "author" | "body" | "stepId"> & { attachmentIds?: string[]; expectedRunId?: string | null }
): Promise<HarnessMessage> {
  const attachments = input.attachmentIds?.length
    ? await requireAttachments(root, input.attachmentIds)
    : [];
  const message: HarnessMessage = {
    id: crypto.randomUUID(),
    author: input.author,
    body: input.body.trim(),
    createdAt: new Date().toISOString(),
    ...(input.stepId ? { stepId: input.stepId } : {}),
    ...(attachments.length ? { attachments } : {})
  };
  if (!message.body) {
    throw new Error("Message body is required.");
  }
  await appendTaskMessages(root, taskId, [message], input.expectedRunId);
  return message;
}

export async function appendTaskMessages(root: string, taskId: string, messages: HarnessMessage[], expectedRunId?: string | null): Promise<number> {
  const added: HarnessMessage[] = [];
  const task = await updateTask(root, taskId, current => {
    if (expectedRunId !== undefined && (current.runId ?? null) !== expectedRunId) throw new TaskAttemptConflict();
    const seen = new Set(current.messages?.map(message => message.id));
    for (const message of messages) {
      if (seen.has(message.id)) continue;
      seen.add(message.id);
      added.push(message);
    }
    if (!added.length) return current;
    return { ...current, messages: [...(current.messages ?? []), ...added], updatedAt: new Date().toISOString() };
  }, { scopes: [...taskScopes(taskId), taskMessagesScope(taskId)] });
  for (const message of added) {
    if (message.author === "operator") void captureFromOperatorMessage(root, task, message.body).catch(() => {});
  }
  return added.length;
}
