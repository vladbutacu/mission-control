import { createRouteRateLimiter } from "../rate-limit.ts";
import { readPollStatus } from "../../connectors/source-poll-state.ts";
import { configureAutomation, automationSources } from "../../connectors/automation-sources.ts";
import { requireConnection } from "../../connectors/discovery-coverage.ts";
import type { DiscoveryResult } from "../../shared/connector-coverage.ts";
import { previewGhAccount } from "../../connectors/gh-session.ts";
import { ProjectSelectionChanged } from "../../connectors/store.ts";
import { createHash, randomUUID } from "node:crypto";
import { Router } from "express";

import {
  connectWithGhCli,
  connectWithToken,
  disconnectConnector,
  discoverResources,
  patchConnectorConfig
} from "../../connectors/connections.ts";
import { discoverIssues, listDiscoveredIssues, startDiscoveredIssue } from "../../connectors/issue-discovery.ts";
import { recordOperationalEvent } from "../../core/tasks/history.ts";
import { getTask } from "../../core/tasks/tasks.ts";
import { getConnectorAccessToken } from "../../connectors/connections.ts";
import { ClickUpApiError, ClickUpRateLimitError, createReviewedClickUpComment, listClickUpTaskComments, readClickUpTaskForReview } from "../../connectors/providers/clickup-client.ts";
import { fetchClickUpAccount } from "../../connectors/providers/clickup.ts";
import { beginReviewedClickUpComment, cancelPreparedClickUpComment, editPreparedClickUpComment, getClickUpSyncState, pendingReviewedClickUpComment, prepareReviewedClickUpComment, recordReviewedClickUpCommentId, rejectReviewedClickUpComment, verifyReviewedClickUpComment } from "../../connectors/providers/clickup-sync-state.ts";
import { listSubscribedClickUpListIds } from "../../connectors/providers/clickup-sync-state.ts";
import { hasMention } from "../../connectors/automation-policy.ts";
import { asConnectorProviderId, asyncRoute, connectorVaultOptions, param, type ServerOptions } from "./helpers.ts";

function discoveryQuery(query: Record<string, unknown>) {
  const detailed = query["coverage"] === "1";
  const continuation = query["continuation"];
  if (continuation !== undefined && (!detailed || typeof continuation !== "string" || !continuation)) {
    throw new Error("Invalid discovery continuation.");
  }
  return { detailed, continuation };
}

function clickUpReviewDigest(task: NonNullable<Awaited<ReturnType<typeof getTask>>>) {
  return createHash("sha256").update(JSON.stringify({ title: task.title, resolution: task.resolution,
    startedAt: task.startedAt, completedAt: task.completedAt, statusOverride: task.statusOverride, workflowRun: task.workflowRun })).digest("hex");
}

function discoveryResponse<T>(result: DiscoveryResult<T>, detailed: boolean) {
  if (detailed) return result;
  if (result.coverage?.complete === false) throw new Error("Incomplete discovery. Refresh to retry.");
  return result.items;
}

function issueResponse(issues: Awaited<ReturnType<typeof listDiscoveredIssues>>, detailed: boolean) {
  const result = discoveryResponse(issues, detailed);
  if (!Array.isArray(result)) return result;
  return result.map(({ verifiedAt: _verified, fetchedThisScan: _fresh, ...ticket }) => ticket);
}

export function createConnectorsRouter(options: ServerOptions): Router {
  const router = Router();

  async function automationView(id: string) {
    const connection = await requireConnection(options.root, id);
    const sources = await automationSources(options.root, connection);
    if (connection.providerId === "clickup" || !sources.length) return sources;
    const status = await readPollStatus(options.root, id);
    return sources.map(row => ({ ...row, poll: status.find(item => item.revision === row.revision) }));
  }

  router.get("/connectors/:connectionId/automation", asyncRoute(async (req, res) => {
    res.set("Cache-Control", "no-store").json(await automationView(param(req.params["connectionId"], "connectionId")));
  }));

  router.post("/clickup/reviewed-comment/preview", createRouteRateLimiter(30), asyncRoute(async (req, res) => {
    const taskId = typeof req.body?.taskId === "string" ? req.body.taskId : "";
    const task = taskId ? await getTask(options.root, taskId) : undefined;
    const upstream = task?.upstream;
    if (!task || !upstream || upstream.provider !== "clickup" || !upstream.connectionId || !upstream.listId || upstream.closedAt) {
      res.status(409).json({ error: "The linked ClickUp task is unavailable or closed." }); return;
    }
    const connection = await requireConnection(options.root, upstream.connectionId);
    if (connection.status !== "connected" || connection.providerId !== "clickup") { res.status(409).json({ error: "ClickUp connection changed." }); return; }
    if (!(await listSubscribedClickUpListIds(options.root, connection.id)).includes(upstream.listId)) {
      res.status(409).json({ error: "The ClickUp list is not subscribed." }); return;
    }
    const token = await getConnectorAccessToken(connection.id, { root: options.root, ...connectorVaultOptions(options) });
    if (!token) { res.status(403).json({ error: "ClickUp write access is unavailable." }); return; }
    const current = await readClickUpTaskForReview({ token, taskId: upstream.id });
    const currentList = typeof current["list"] === "object" && current["list"] ? String((current["list"] as Record<string, unknown>)["id"] ?? "") : "";
    const listName = typeof current["list"] === "object" && current["list"] ? String((current["list"] as Record<string, unknown>)["name"] ?? upstream.listId) : upstream.listId;
    const teamId = String(current["team_id"] ?? "");
    const status = typeof current["status"] === "object" && current["status"] ? String((current["status"] as Record<string, unknown>)["type"] ?? "") : "";
    const identity = await fetchClickUpAccount(token);
    const team = identity.teams.find(item => item.id === teamId);
    if (current["id"] !== upstream.id || currentList !== upstream.listId || status === "closed" ||
        !teamId || !team) {
      res.status(409).json({ error: "The ClickUp destination changed. Review the current task before posting." }); return;
    }
    const workspace = team.name;
    const milestoneOptions = [...(task.startedAt ? ["Work started"] : []),
      ...(task.resolution === "completed" && task.completedAt ? ["Work completed"] : [])];
    const selected = milestoneOptions;
    const taskName = String(current["name"] ?? "ClickUp task");
    const comment = `${taskName}\n\n${selected.map(value => `• ${value}`).join("\n")}`;
    const attempt = randomUUID();
    const synced = (await getClickUpSyncState(options.root, connection.id)).tasks[upstream.id];
    if (synced && (synced.harnessTaskId !== taskId || synced.listId !== upstream.listId)) {
      res.status(409).json({ error: "The ClickUp link changed. Review again before posting." }); return;
    }
    const ready = await prepareReviewedClickUpComment(options.root, { attempt, connectionId: connection.id,
      clickUpTaskId: upstream.id, harnessTaskId: taskId, listId: upstream.listId, text: comment,
      state: "prepared", createdAt: new Date().toISOString(), providerUserId: String(identity.id ?? ""), workspace,
      providerUpdatedAt: String(current["date_updated"] ?? ""), providerTitle: taskName, teamId, listName,
      sourceDigest: clickUpReviewDigest(task) });
    if (!ready) { res.status(409).json({ error: "A comment is already awaiting reconciliation for this ClickUp task." }); return; }
    res.set("Cache-Control", "no-store").json({ attempt, taskId, connectionId: connection.id,
      workspace, listId: upstream.listId, listName, target: upstream.id, targetName: taskName, targetUrl: "https://app.clickup.com/t/" + encodeURIComponent(upstream.id),
      milestones: selected, milestoneOptions, mentions: [], comment });
  }));

  router.post("/clickup/reviewed-comment/submit", createRouteRateLimiter(30), asyncRoute(async (req, res) => {
    const { attempt, taskId, connectionId, text, authorize, confirm, repeatAcknowledged } = req.body ?? {};
    if (![attempt, taskId, connectionId, text].every(value => typeof value === "string" && value.trim()) ||
        authorize !== true || confirm !== true || text.length > 8000) { res.status(400).json({ error: "Review and authorize the comment before posting." }); return; }
    if (hasMention(text)) { res.status(400).json({ error: "Comments cannot include an @mc automation mention." }); return; }
    const state = await getClickUpSyncState(options.root, connectionId);
    const prepared = state.reviewedComments?.[attempt];
    if (!prepared || prepared.state !== "prepared") { res.status(409).json({ error: "The reviewed comment changed or was already used." }); return; }
    if (repeatAcknowledged !== true && Object.values(state.reviewedComments ?? {}).some(row =>
      row.state === "verified" && row.clickUpTaskId === prepared.clickUpTaskId && row.text === text)) {
      res.json({ state: "repeat" }); return;
    }
    const task = await getTask(options.root, taskId);
    const upstream = task?.upstream;
    if (!task || upstream?.provider !== "clickup" || !upstream.listId || upstream.connectionId !== connectionId || upstream.closedAt ||
        prepared.harnessTaskId !== taskId || prepared.clickUpTaskId !== upstream.id || prepared.listId !== upstream.listId) {
      res.status(409).json({ error: "The linked ClickUp task changed. Review again before posting." }); return;
    }
    if (clickUpReviewDigest(task) !== prepared.sourceDigest) { res.status(409).json({ error: "The ticket changed. Review the progress comment again." }); return; }
    const linked = (await getClickUpSyncState(options.root, connectionId)).tasks[upstream.id];
    if (linked && (linked.harnessTaskId !== taskId || linked.listId !== upstream.listId)) { res.status(409).json({ error: "The ClickUp link changed. Review again before posting." }); return; }
    const connection = await requireConnection(options.root, connectionId);
    if (connection.status !== "connected" || connection.providerId !== "clickup") {
      res.status(403).json({ error: "The ClickUp connection changed. Review access before posting." }); return;
    }
    const subscribed = await listSubscribedClickUpListIds(options.root, connectionId);
    if (!subscribed.includes(upstream.listId)) { res.status(409).json({ error: "The ClickUp list is no longer subscribed. Review the destination." }); return; }
    const token = await getConnectorAccessToken(connection.id, { root: options.root, ...connectorVaultOptions(options) });
    if (!token) { res.status(403).json({ error: "ClickUp write access is unavailable." }); return; }
    const current = await readClickUpTaskForReview({ token, taskId: upstream.id });
    const identity = await fetchClickUpAccount(token);
    const currentTeam = identity.teams.find(team => team.id === String(current["team_id"] ?? ""));
    if (String(identity.id ?? "") !== prepared.providerUserId || String(current["date_updated"] ?? "") !== prepared.providerUpdatedAt ||
        String(current["name"] ?? "") !== prepared.providerTitle || String(current["team_id"] ?? "") !== prepared.teamId ||
        currentTeam?.name !== prepared.workspace) {
      res.status(409).json({ error: "The ClickUp account or task changed. Review the current destination." }); return;
    }
    const currentList = typeof current["list"] === "object" && current["list"] ? String((current["list"] as Record<string, unknown>)["id"] ?? "") : "";
    const status = typeof current["status"] === "object" && current["status"] ? String((current["status"] as Record<string, unknown>)["type"] ?? "") : "";
    const currentListName = typeof current["list"] === "object" && current["list"] ? String((current["list"] as Record<string, unknown>)["name"] ?? "") : "";
    if (current["id"] !== upstream.id || currentList !== upstream.listId || currentListName !== prepared.listName || status === "closed") { res.status(409).json({ error: "The ClickUp destination changed. Review again before posting." }); return; }
    const existingComments = await listClickUpTaskComments({ token, taskId: upstream.id });
    const latestTask = await getTask(options.root, taskId);
    const latestUpstream = latestTask?.upstream;
    if (!latestTask || clickUpReviewDigest(latestTask) !== prepared.sourceDigest || latestUpstream?.provider !== "clickup" ||
        latestUpstream.id !== prepared.clickUpTaskId || latestUpstream.connectionId !== connectionId || latestUpstream.listId !== prepared.listId || latestUpstream.closedAt) {
      res.status(409).json({ error: "The ticket link changed. Review the current ClickUp destination." }); return;
    }
    const latestLink = (await getClickUpSyncState(options.root, connectionId)).tasks[prepared.clickUpTaskId];
    if (latestLink && (latestLink.harnessTaskId !== taskId || latestLink.listId !== prepared.listId)) {
      res.status(409).json({ error: "The ClickUp link changed. Review the current destination." }); return;
    }
    const pending = { ...prepared, state: "pending" as const, submissionStartedAt: new Date().toISOString(),
      priorCommentIds: existingComments.map(comment => comment.id).filter(Boolean) };
    if (prepared.text !== text && !(await editPreparedClickUpComment(options.root, connectionId, attempt, text))) {
      res.status(409).json({ error: "The reviewed comment changed or was already used." }); return;
    }
    const reserved = await beginReviewedClickUpComment(options.root, { ...pending, text });
    if (!reserved) { res.status(409).json({ error: "A comment is already awaiting reconciliation for this ClickUp task." }); return; }
    let providerCreated = false;
    try {
      const created = await createReviewedClickUpComment({ token, taskId: upstream.id, text });
      providerCreated = true;
      if (!(await recordReviewedClickUpCommentId(options.root, connectionId, attempt, created.id, created.url))) {
        res.json({ state: "pending" }); return;
      }
      const comments = await listClickUpTaskComments({ token, taskId: upstream.id });
      if (!comments.some(comment => comment.id === created.id && comment.text === text)) { res.json({ state: "pending" }); return; }
      if (!await verifyReviewedClickUpComment(options.root, connectionId, attempt, created.id, created.url)) {
        res.status(409).json({ error: "Comment receipt changed. Refresh the ticket." }); return;
      }
      res.json({ state: "verified", url: created.url });
    } catch (error) {
      if (!providerCreated && (error instanceof ClickUpRateLimitError || error instanceof ClickUpApiError && error.status >= 400 && error.status < 500 && error.status !== 408)) {
        await rejectReviewedClickUpComment(options.root, connectionId, attempt);
        if (error instanceof ClickUpRateLimitError) {
          res.status(429).json({ error: "ClickUp is rate limiting comment writes. Review again after the limit clears." }); return;
        }
        res.status(error.status === 401 || error.status === 403 ? 403 : 400).json({ error: "ClickUp rejected the comment write. Review access and try again." });
        return;
      }
      res.json({ state: "pending" });
    }
  }));

  router.post("/clickup/reviewed-comment/reconcile", createRouteRateLimiter(30), asyncRoute(async (req, res) => {
    const attempt = typeof req.body?.attempt === "string" ? req.body.attempt : "";
    const state = await getClickUpSyncState(options.root, typeof req.body?.connectionId === "string" ? req.body.connectionId : undefined);
    const entry = state.reviewedComments?.[attempt];
    if (!entry || entry.state !== "pending") { res.status(404).json({ error: "Pending comment not found." }); return; }
    const token = await getConnectorAccessToken(entry.connectionId, { root: options.root, ...connectorVaultOptions(options) });
    if (!token) { res.status(403).json({ error: "ClickUp write access is unavailable." }); return; }
    const comments = await listClickUpTaskComments({ token, taskId: entry.clickUpTaskId });
    const matches = comments.filter(comment => comment.id && (!entry.commentId ? !entry.priorCommentIds?.includes(comment.id) : comment.id === entry.commentId) &&
      comment.text === entry.text && comment.authorId === entry.providerUserId &&
      Number(comment.date) >= Date.parse(entry.submissionStartedAt ?? ""));
    if (matches.length !== 1) { res.json({ state: "pending" }); return; }
    const url = `https://app.clickup.com/t/${encodeURIComponent(entry.clickUpTaskId)}?comment=${encodeURIComponent(matches[0]!.id)}`;
    const commentId = matches[0]!.id;
    if (!entry.commentId && req.body?.confirmCommentId !== commentId) {
      res.json({ state: "candidate", commentId, url }); return;
    }
    if (!await verifyReviewedClickUpComment(options.root, entry.connectionId, attempt, commentId, url)) {
      res.status(409).json({ error: "Comment receipt changed. Refresh the ticket." }); return;
    }
    res.json({ state: "verified", url });
  }));

  router.get("/clickup/reviewed-comment/pending/:taskId", asyncRoute(async (req, res) => {
    const taskId = param(req.params["taskId"], "taskId");
    res.set("Cache-Control", "no-store").json(await pendingReviewedClickUpComment(options.root, taskId) ?? null);
  }));

  router.delete("/clickup/reviewed-comment/preview/:attempt", asyncRoute(async (req, res) => {
    const attempt = param(req.params["attempt"], "attempt");
    const connectionId = typeof req.body?.connectionId === "string" ? req.body.connectionId : "";
    res.status(await cancelPreparedClickUpComment(options.root, connectionId, attempt) ? 204 : 409).end();
  }));

  router.post("/connectors/:connectionId/automation", asyncRoute(async (req, res) => {
    if (req.body?.revision === undefined) throw Error("Refresh the source before saving.");
    const id = param(req.params["connectionId"], "connectionId");
    await configureAutomation(options.root, id, req.body, connectorVaultOptions(options));
    res.json(await automationView(id));
  }));

  router.post("/connectors/:connectionId/gh-preview", asyncRoute(async (req, res) => {
    const id = param(req.params["connectionId"], "connectionId");
    res.set("Cache-Control", "no-store").json(await previewGhAccount(options.root, id));
  }));

  router.post(
    "/connectors/:providerId/connect",
    asyncRoute(async (req, res) => {
      const providerId = asConnectorProviderId(param(req.params["providerId"], "providerId"));
      const { connectionId, enroll, verifySubject, refreshGeneration, method = "token" } = req.body ?? {};
      if ((verifySubject !== undefined && (method !== "gh" || !connectionId ||
          typeof verifySubject !== "string" || !/^[1-9]\d*$/.test(verifySubject))) ||
          (refreshGeneration !== undefined && (method !== "gh" || !connectionId || verifySubject !== undefined ||
            !Number.isSafeInteger(refreshGeneration) || refreshGeneration < 1)) ||
          (method !== "gh" && method !== "token") ||
          (connectionId !== undefined && (typeof connectionId !== "string" || !connectionId.trim())) ||
          (enroll !== undefined && (enroll !== true || connectionId !== undefined))) {
        res.status(400).json({ error: "Select one account or add a new account." });
        return;
      }
      const intent = { ...connectorVaultOptions(options), actor: "operator",
        ...(connectionId !== undefined && { connectionId }), ...(enroll && { enroll: true }) };

      if (method === "gh") {
        if (providerId !== "github") {
          res.status(400).json({ error: "GitHub CLI auth is only available for GitHub." });
          return;
        }
        res.json(await connectWithGhCli(options.root, { ...intent, verifySubject, refreshGeneration }));
        return;
      }

      const token = typeof req.body?.token === "string" ? req.body.token : "";
      res.json(await connectWithToken(options.root, providerId, token, intent));
    })
  );

  router.delete(
    "/connectors/:connectionId",
    asyncRoute(async (req, res) => {
      const removed = await disconnectConnector(
        options.root,
        param(req.params["connectionId"], "connectionId"),
        { ...connectorVaultOptions(options), actor: "operator" }
      );
      if (!removed) {
        res.status(404).json({ error: "Connection not found" });
        return;
      }
      res.status(204).end();
    })
  );

  router.patch(
    "/connectors/:connectionId",
    asyncRoute(async (req, res) => {
      const config = req.body?.config ?? req.body ?? {};
      if (Object.hasOwn(config, "projectIds") && !Object.hasOwn(req.body, "expectedProjectIds")) {
        res.status(409).json({ error: "Review project access before saving." });
        return;
      }
      try {
        const connection = await patchConnectorConfig(
          options.root,
          param(req.params["connectionId"], "connectionId"),
          config,
          "operator",
          req.body?.expectedProjectIds
        );
        res.json(connection);
      } catch (error) {
        if (!(error instanceof ProjectSelectionChanged)) throw error;
        res.status(409).json({ error: error.message });
      }
    })
  );

  router.get(
    "/connectors/:connectionId/resources",
    asyncRoute(async (req, res) => {
      const { detailed, continuation } = discoveryQuery(req.query);
      const resources = await discoverResources(
        options.root,
        param(req.params["connectionId"], "connectionId"),
        {
          ...connectorVaultOptions(options),
          refresh: req.query["refresh"] === "1" || req.query["refresh"] === "true"
        }, continuation
      );
      res.json(discoveryResponse(resources, detailed));
    })
  );

  router.post(
    "/connectors/:connectionId/import",
    asyncRoute(async (req, res) => {
      const id = param(req.params["connectionId"], "connectionId");
      const { detailed, continuation } = discoveryQuery(req.query);
      const issues = await discoverIssues(options.root, id, { ...connectorVaultOptions(options), scope: req.query["scope"], detailed, refreshDependencies: req.query["refreshDependencies"] === "1", incremental: detailed && req.query["incremental"] === "1" }, continuation);
      const partial = issues.coverage?.complete === false;
      await recordOperationalEvent(options.root, {
        id: `connector:${id}:import:${randomUUID()}`,
        eventTime: new Date().toISOString(),
        actor: "operator",
        action: "connector_imported",
        outcome: partial ? "partial" : "success",
        summary: partial ? "Ticket discovery incomplete. Previous results retained." :
          `Discovered ${issues.total ?? issues.items.length} open ticket${(issues.total ?? issues.items.length) === 1 ? "" : "s"}.`,
        targetId: id,
        targetTitle: "Provider connection"
      });
      res.json(issueResponse(issues, detailed));
    })
  );

  router.get("/connectors/:connectionId/issues", asyncRoute(async (req, res) => {
    const { detailed, continuation } = discoveryQuery(req.query);
    if (continuation) throw new Error("Resume ticket discovery through import.");
    const issues = await listDiscoveredIssues(options.root, param(req.params["connectionId"], "connectionId"));
    res.json(issueResponse(issues, detailed));
  }));

  router.post("/connectors/:connectionId/issues/start", asyncRoute(async (req, res) => {
    const id = param(req.params["connectionId"], "connectionId");
    res.json(await startDiscoveredIssue(options.root, id, req.body?.key, {
      scope: req.body?.scope,
      ...connectorVaultOptions(options), expectedProjectId: req.body?.expectedProjectId
    }));
  }));

  return router;
}
