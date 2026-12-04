import { runValidatedIntakeAgentTurn, type RunIntakeOptions } from "./classifier.ts";
import { resolveWorkspaceFromText } from "../paths/targets.ts";
import { getProject, type ProjectRecord } from "../projects/registry.ts";
import type {
  HarnessMessage,
  HarnessTask,
  IntakeScope,
  IntakeQueueItem,
  IntakeSession
} from "../types.ts";
import type { ReviewPreference } from "../workflows/review-policy.ts";
import {
  createTaskFromDraft,
  draftFromLastAgentMessage,
  normalizeDraft,
  parseIntakeReply,
  validateDraftWorkflow
} from "./drafts.ts";
import {
  emptyIntakeSession,
  intakeScopeKey,
  intakeTimestamp,
  makeIntakeMessage,
  normalizeIntakeScope,
  readIntakeSessionFile,
  touchIntakeSession,
  updateIntakeSessionFile,
  writeIntakeSessionFile
} from "./session.ts";

async function hydratePendingDraft(root: string, session: IntakeSession): Promise<IntakeSession> {
  if (session.pendingDraft?.ready) return session;
  const draft = await draftFromLastAgentMessage(root, session.messages);
  if (draft?.ready && draft.title && draft.description) {
    return { ...session, pendingDraft: draft };
  }
  return session;
}

export async function getIntakeSession(root: string, scope?: IntakeScope): Promise<IntakeSession> {
  const normalizedScope = normalizeIntakeScope(scope);
  const existing = await readIntakeSessionFile(root, normalizedScope);
  if (existing && existing.status === "active") {
    const hydrated = await hydratePendingDraft(root, existing);
    if (hydrated.pendingDraft && !existing.pendingDraft) {
      return writeIntakeSessionFile(root, hydrated);
    }
    return hydrated;
  }
  return writeIntakeSessionFile(root, await emptyIntakeSession(root, normalizedScope));
}

export async function resetIntakeSession(root: string, scope?: IntakeScope): Promise<IntakeSession> {
  const normalizedScope = normalizeIntakeScope(scope);
  const existing = await readIntakeSessionFile(root, normalizedScope);
  if (existing && existing.status === "active") {
    await writeIntakeSessionFile(root, { ...existing, status: "archived", updatedAt: intakeTimestamp() });
  }
  return writeIntakeSessionFile(root, await emptyIntakeSession(root, normalizedScope));
}

async function updateIntakeSession(
  root: string,
  scope: IntakeScope | undefined,
  updater: (session: IntakeSession) => IntakeSession
): Promise<IntakeSession> {
  return updateIntakeSessionFile(root, scope, (session) => hydratePendingDraft(root, session), updater);
}

export async function addIntakeMessage(
  root: string,
  input: Pick<HarnessMessage, "author" | "body"> & { attachmentIds?: string[]; reviewPreference?: ReviewPreference },
  scope?: IntakeScope
): Promise<HarnessMessage> {
  const message = makeIntakeMessage(input.author, input.body);
  if (!message.body) {
    throw new Error("Message body is required.");
  }
  const attachmentIds =
    input.attachmentIds && input.attachmentIds.length > 0 ? input.attachmentIds : undefined;
  await updateIntakeSession(root, scope, (session) => ({
    ...session,
    messages: [...session.messages, message],
    ...(message.author === "operator"
      ? { queue: [...(session.queue ?? []), queueItemForMessage(message, attachmentIds, input.reviewPreference)] }
      : {}),
    updatedAt: intakeTimestamp()
  }));
  return message;
}

export { repairJsonStringLiterals } from "./schema.ts";
export { parseIntakeReply };

const activeQueueDrains = new Map<string, Promise<void>>();

async function projectForScope(root: string, scope: IntakeScope): Promise<ProjectRecord | undefined> {
  if (scope.kind !== "project") return undefined;
  const project = await getProject(root, scope.projectId);
  if (!project) {
    throw new Error(`Project not found: ${scope.projectId}`);
  }
  if (project.status !== "active") {
    throw new Error("Project is paused.");
  }
  return project;
}

export interface IntakeTurnResult {
  reply: string;
  task?: HarnessTask;
}

export async function runIntakeTurn(root: string, options?: RunIntakeOptions): Promise<IntakeTurnResult> {
  const scope = normalizeIntakeScope(options?.scope);
  const project = await projectForScope(root, scope);
  const session = await getIntakeSession(root, scope);
  if (session.status !== "active") {
    throw new Error("Intake session is not active.");
  }

  const { output, agent, modelPoolId, sessionId } = await runValidatedIntakeAgentTurn(root, session, options, project);

  await addIntakeMessage(root, { author: "agent", body: output.reply }, scope);

  let draft = normalizeDraft(output.ticket);
  if (draft) draft = await validateDraftWorkflow(root, draft);

  if (draft?.ready && draft.title && draft.description) {
    const workspace = project
      ? undefined
      : await resolveWorkspaceFromText(session.messages.map((message) => message.body).join("\n\n"), {
        fallbackRoot: root,
        harnessRoot: root
      });
    const task = await createTaskFromDraft(root, draft, { ...(project ? { project } : {}) }, workspace?.targets);
    const archived = await readIntakeSessionFile(root, scope);
    if (archived) {
      const { pendingDraft: _draft, ...archivedWithoutDraft } = archived;
      await writeIntakeSessionFile(root, {
        ...archivedWithoutDraft,
        status: "task_created",
        createdTaskId: task.id,
        updatedAt: intakeTimestamp()
      });
    }
    await resetIntakeSession(root, scope);
    return { reply: output.reply, task };
  }

  await updateIntakeSession(root, scope, (current) => {
    const { agentSessionId: _previousSessionId, agentSessionModelPool: _previousPool, ...rest } = current;
    return {
      ...rest,
      agent,
      ...(draft !== undefined ? { pendingDraft: draft } : {}),
      ...(sessionId !== undefined ? { agentSessionId: sessionId } : {}),
      ...(sessionId && modelPoolId ? { agentSessionModelPool: modelPoolId } : {}),
      updatedAt: intakeTimestamp()
    };
  });

  return { reply: output.reply };
}

export async function dismissIntakeDraft(root: string, scope?: IntakeScope): Promise<IntakeSession> {
  return updateIntakeSession(root, scope, (session) => {
    const { pendingDraft: _draft, ...rest } = session;
    return touchIntakeSession(rest);
  });
}

export async function confirmIntakeDraft(
  root: string, scope?: IntakeScope, reviewPreference?: ReviewPreference
): Promise<IntakeTurnResult> {
  const normalizedScope = normalizeIntakeScope(scope);
  const project = await projectForScope(root, normalizedScope);
  const session = await getIntakeSession(root, normalizedScope);
  let draft = session.pendingDraft ?? (await draftFromLastAgentMessage(root, session.messages));
  if (!draft?.ready || !draft.title || !draft.description) {
    throw new Error("No ready intake draft to confirm.");
  }

  draft = await validateDraftWorkflow(root, draft);

  const task = await createTaskFromDraft(root, draft, {
    ...(project ? { project } : {}),
    ...(reviewPreference ? { reviewPreference } : {})
  });
  const archived = await readIntakeSessionFile(root, normalizedScope);
  if (archived) {
    const { pendingDraft: _confirmDraft, ...archivedWithoutDraft } = archived;
    await writeIntakeSessionFile(root, {
      ...archivedWithoutDraft,
      status: "task_created",
      createdTaskId: task.id,
      updatedAt: intakeTimestamp()
    });
  }
  await resetIntakeSession(root, normalizedScope);
  return { reply: `Opened ticket: ${task.title}`, task };
}

function queueItemForMessage(
  message: HarnessMessage, attachmentIds?: string[], reviewPreference?: ReviewPreference
): IntakeQueueItem {
  return {
    id: globalThis.crypto.randomUUID(),
    messageId: message.id,
    status: "pending",
    createdAt: intakeTimestamp(),
    ...(attachmentIds ? { attachmentIds } : {}),
    ...(reviewPreference ? { reviewPreference } : {})
  };
}

async function markQueueItem(
  root: string,
  scope: IntakeScope | undefined,
  itemId: string,
  patch: Partial<IntakeQueueItem>
): Promise<IntakeSession> {
  return updateIntakeSession(root, scope, (session) => ({
    ...session,
    queue: (session.queue ?? []).map((item) => (item.id === itemId ? { ...item, ...patch } : item)),
    updatedAt: intakeTimestamp()
  }));
}

function queuedMessage(session: IntakeSession, item: IntakeQueueItem): HarnessMessage | undefined {
  return session.messages.find((message) => message.id === item.messageId);
}

/** Attachment ids uploaded during the current intake conversation segment: from
 * just after the most recent ticket-creating item up to and including the item
 * being processed. An item that already produced a ticket carries a taskId and
 * ends its segment, so an earlier turn's orphaned uploads are carried onto the
 * next ticket the agent opens (instead of being stranded on a completed item),
 * while files from an already-filed ticket or a later, independent ticket are
 * not leaked onto this one. */
function pendingAttachmentIds(session: IntakeSession, currentItem: IntakeQueueItem): string[] {
  const queue = session.queue ?? [];
  const currentIndex = queue.findIndex((item) => item.id === currentItem.id);
  if (currentIndex < 0) return [...new Set(currentItem.attachmentIds ?? [])];
  let segmentStart = 0;
  for (let i = currentIndex; i >= 0; i--) {
    if (queue[i]?.taskId) {
      segmentStart = i + 1;
      break;
    }
  }
  return [
    ...new Set(queue.slice(segmentStart, currentIndex + 1).flatMap((item) => item.attachmentIds ?? []))
  ];
}

async function appendAgentMessage(root: string, scope: IntakeScope | undefined, body: string): Promise<void> {
  await addIntakeMessage(root, { author: "agent", body }, scope);
}

async function processQueueItem(
  root: string,
  scope: IntakeScope,
  item: IntakeQueueItem,
  options?: RunIntakeOptions
): Promise<void> {
  const project = await projectForScope(root, scope);
  const startedAt = intakeTimestamp();
  await markQueueItem(root, scope, item.id, {
    status: "running",
    startedAt,
    lastActivityAt: startedAt,
    activity: "classifying request"
  });

  const session = await getIntakeSession(root, scope);
  const message = queuedMessage(session, item);
  if (!message) {
    await markQueueItem(root, scope, item.id, {
      status: "failed",
      completedAt: intakeTimestamp(),
      error: "Queued intake message no longer exists."
    });
    return;
  }

  try {
    const {
      pendingDraft: _pendingDraft,
      agentSessionId: _agentSessionId,
      ...sessionWithoutDraft
    } = session;
    const classifierSession: IntakeSession = {
      ...sessionWithoutDraft,
      messages: [message]
    };
    const workspace = project
      ? undefined
      : await resolveWorkspaceFromText(message.body, { fallbackRoot: root, harnessRoot: root });
    const { output } = await runValidatedIntakeAgentTurn(
      root,
      classifierSession,
      {
        ...options,
        onActivity: (activity) => {
          void markQueueItem(root, scope, item.id, {
            lastActivityAt: activity.at,
            activity: activity.label
          });
          options?.onActivity?.(activity);
        }
      },
      project
    );

    let draft = normalizeDraft(output.ticket);
    if (draft) draft = await validateDraftWorkflow(root, draft);

    if (draft?.ready && draft.title && draft.description) {
      const task = await createTaskFromDraft(
        root,
        draft,
        { ...(project ? { project } : {}),
          ...(item.reviewPreference ? { reviewPreference: item.reviewPreference } : {}) },
        workspace?.targets,
        pendingAttachmentIds(session, item)
      );
      await appendAgentMessage(root, scope, `Opened ticket: ${task.title}`);
      await markQueueItem(root, scope, item.id, {
        status: "completed",
        completedAt: intakeTimestamp(),
        taskId: task.id,
        activity: "ticket created"
      });
      return;
    }

    await appendAgentMessage(root, scope, output.reply);
    await markQueueItem(root, scope, item.id, {
      status: "completed",
      completedAt: intakeTimestamp(),
      activity: "classification complete"
    });
  } catch (err) {
    const error = (err as Error).message;
    await appendAgentMessage(root, scope, `Intake classification failed: ${error}`);
    await markQueueItem(root, scope, item.id, {
      status: "failed",
      completedAt: intakeTimestamp(),
      error,
      activity: "classification failed"
    });
  }
}

export async function drainIntakeQueue(root: string, options?: RunIntakeOptions): Promise<void> {
  const scope = normalizeIntakeScope(options?.scope);
  const key = `${root}:${intakeScopeKey(scope)}`;
  const active = activeQueueDrains.get(key);
  // The active drain may already have seen an empty queue and be about to
  // exit, so drain again after it instead of dropping this wakeup.
  if (active) return active.catch(() => {}).then(() => drainIntakeQueue(root, options));
  const drain = (async () => {
    try {
      while (true) {
        const session = await getIntakeSession(root, scope);
        const nextItem = (session.queue ?? []).find((item) => item.status === "pending");
        if (!nextItem) return;
        await processQueueItem(root, scope, nextItem, options);
      }
    } finally {
      activeQueueDrains.delete(key);
    }
  })();
  activeQueueDrains.set(key, drain);
  return drain;
}

/** Resolves once no intake queue drain is running. Lets tests wait for
 * background intake writes before removing the root they write to. */
export async function settleIntakeQueues(): Promise<void> {
  while (activeQueueDrains.size > 0) {
    await Promise.allSettled([...activeQueueDrains.values()]);
    // A chained drain starts one microtask after the one it waited on.
    await new Promise((resolve) => setImmediate(resolve));
  }
}

export function startIntakeQueue(root: string, options?: RunIntakeOptions): void {
  void drainIntakeQueue(root, options).catch(() => {});
}

/** Reset a failed intake queue item to pending and re-run its classification in
 * place (the original operator message is reclassified, not duplicated). */
export async function retryIntakeQueueItem(
  root: string,
  scope: IntakeScope,
  itemId: string,
  options?: RunIntakeOptions
): Promise<IntakeSession> {
  const session = await getIntakeSession(root, scope);
  const item = (session.queue ?? []).find((queueItem) => queueItem.id === itemId);
  if (!item) {
    throw new Error("Intake item not found.");
  }
  if (item.status !== "failed") {
    throw new Error("Only failed intake items can be retried.");
  }
  await updateIntakeSession(root, scope, (current) => ({
    ...current,
    queue: (current.queue ?? []).map((queueItem) => {
      if (queueItem.id !== itemId) return queueItem;
      const {
        error: _error,
        completedAt: _completedAt,
        startedAt: _startedAt,
        lastActivityAt: _lastActivityAt,
        activity: _activity,
        ...reset
      } = queueItem;
      return { ...reset, status: "pending" as const };
    }),
    updatedAt: intakeTimestamp()
  }));
  void startIntakeQueue(root, { ...options, scope });
  return getIntakeSession(root, scope);
}
