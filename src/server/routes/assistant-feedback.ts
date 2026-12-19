import { lifecyclePath, lifecycleService } from "./assistant-lifecycle.ts";
import type { RunStore } from "../../assistant/automation-watch.ts";
import { automationConsent } from "./assistant-consent.ts";
import { automationPath, registerAutomation } from "./assistant-automation.ts";
import type { AutomationPlanner } from "../../assistant/automation.ts";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Express } from "express";
import { inboxAction } from "../../assistant/inbox-policy.ts";
import { handoffSimulation } from "./assistant-handoff.ts";
import { reviewNavigation } from "./assistant-review.ts";
import { asyncRoute } from "./helpers.ts";
import { safeRootPath, withFileLock, writeJsonFile } from "../../core/infra/fs.ts";
import { containedPath } from "../../core/paths/contained.ts";
import { feedbackState, simulatedStart, validDeferral, validFeedback, uuid, withdrawal, withdrawnSimulation, type AssistantSimulation, type FeedbackState } from "../../shared/assistant-simulation.ts";

const file = "data/state/sam-feedback.json";

type Stored = FeedbackState & { anchor: number };

async function load(root: string, mode: "initialize" | "existing"): Promise<Stored> {
  try {
    return JSON.parse(await readFile(safeRootPath(root, file), "utf8")) as Stored;
  } catch (error) {
    if (mode === "existing" || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const initial = { sessionId: randomUUID(), receipt: null, anchor: Date.now() };
    await writeJsonFile(root, file, initial);
    return initial;
  }
}

export function registerFeedback(app: Express, directory: string, simulation: AssistantSimulation, planner?: AutomationPlanner, store?: RunStore): boolean {
  const root = realpathSync(directory);
  const temporary = realpathSync(tmpdir());
  if (temporary === path.parse(temporary).root || root === temporary || !containedPath(temporary, root)) return false;
  const { proposal } = simulation;
  const reviews = process.env["HARNESS_SAM_ENGINEERING"] === "1" ? reviewNavigation(root) : undefined;

  const handoff = reviews && process.env["HARNESS_SAM_HANDOFF"] === "1" ? handoffSimulation(root, reviews) : undefined;

  function locked<T>(operation: (feedback: Stored, state: typeof proposal.state, now: number, clock: () => number) => T | Promise<T>,
    mode: "initialize" | "existing" = "initialize") {
    return withFileLock(root, file, async () => {
      const { anchor, ...feedback } = await load(root, mode);
      if (!Number.isSafeInteger(anchor)) throw new Error("Invalid simulation clock");
      const clock = () => simulatedStart + Date.now() - anchor;
      const now = clock();
      const state = feedbackState(feedback, proposal, now);
      if (!state) throw new Error("Invalid feedback state");
      return operation({ anchor, ...feedback }, state, now, clock);
    });
  }

  app.get("/api/assistant", asyncRoute(async (_req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      res.json(await locked(async ({ anchor, ...feedback }, state, simulatedNow, clock) => {
        if (state === "pending" && feedback.wake?.consumedAt === null) {
          feedback.wake.consumedAt = new Date(simulatedNow).toISOString();
          await writeJsonFile(root, file, { anchor, ...feedback });
        }
        const snapshot = state === "withdrawn" ? withdrawnSimulation(simulation, feedback)
          : { ...simulation, proposal: { ...proposal, state }, feedback };
        const engineering = await reviews?.choice(feedback.sessionId);
        const reminder = consent?.receipt(feedback.sessionId, simulatedNow);
        const permitted = engineering && handoff?.available(feedback.sessionId, engineering);
        return { ...snapshot, simulatedNow, ...(engineering && { engineering }), ...(permitted && { handoff: true }),
          ...(lifecycle && { lifecycle: await lifecycle.read(feedback.sessionId, clock) }),
          ...(engineering && planner && { automation: true }), ...(reminder && { reminder }) };
      }));
    } catch {
      res.status(503).json({ error: "feedback_unavailable" });
    }
  }));

  const consent = reviews && planner && process.env["HARNESS_SAM_ACTIVATION"] === "1"
    ? automationConsent(root, reviews, !!store) : undefined;
  const lifecycle = consent && store && planner ? lifecycleService(root, store, planner, locked) : undefined;
  const consentPath = automationPath + "/consent";
  const guarded = ["/api/assistant/feedback", "/api/assistant/cancel", "/api/assistant/action"];
  if (reviews) guarded.push("/api/assistant/open-review");
  if (handoff) guarded.push("/api/assistant/handoff");
  if (reviews && planner) guarded.push(automationPath);
  if (consent) guarded.push(consentPath);
  if (lifecycle) guarded.push(lifecyclePath);
  app.post(guarded, (req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (req.headers.origin !== `${req.protocol}://${req.headers.host}`) {
      res.status(403).json({ error: "origin_denied" });
      return;
    }
    next();
  });

  function engineeringRoute(path: string, operation: (sessionId: string, body: unknown, clock: () => number) => Promise<{ status: number; data: unknown }>) {
    app.post(path, asyncRoute(async (req, res) => {
      try {
        const result = await locked(({ sessionId }, _state, _now, clock) => operation(sessionId, req.body, clock), "existing");
        res.status(result.status).json(result.data);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          res.status(401).json({ error: "session_mismatch" });
          return;
        }
        res.status(503).json({ error: "review_unavailable" });
      }
    }));
  }
  if (reviews && planner) registerAutomation(app, reviews, planner, locked, consent);
  if (consent) engineeringRoute(consentPath, consent.submit);
  lifecycle?.register(app);
  if (reviews) engineeringRoute("/api/assistant/open-review", reviews.open);
  if (handoff) engineeringRoute("/api/assistant/handoff", handoff.submit);

  app.post("/api/assistant/action", asyncRoute(async (req, res) => {
    try {
      const result = await locked((saved, state, now) => inboxAction(root, proposal, saved, state, now, req.body));
      res.status(result.status).json(result.data);
    } catch {
      res.status(503).json({ error: "action_unavailable" });
    }
  }));

  app.post("/api/assistant/cancel", asyncRoute(async (req, res) => {
    const body = req.body;
    if (!body || Object.keys(body).length !== 4 || body.version !== 1 || !uuid(body.sessionId) ||
        typeof body.occurrence !== "string" || !Number.isSafeInteger(body.expectedRevision)) {
      res.status(422).json({ error: "invalid_cancellation" });
      return;
    }
    try {
      const result = await locked(async feedback => {
        if (body.sessionId !== feedback.sessionId) return { status: 401, data: { error: "session_mismatch" } };
        if (body.occurrence !== withdrawal.occurrence || body.expectedRevision !== withdrawal.supersededRevision) {
          return { status: 409, data: { error: "stale_appointment" } };
        }
        if (!feedback.withdrawal) await writeJsonFile(root, file, { ...feedback, withdrawal });
        return { status: 200, data: withdrawal };
      });
      res.status(result.status).json(result.data);
    } catch {
      res.status(503).json({ error: "feedback_unavailable" });
    }
  }));

  app.post("/api/assistant/feedback", asyncRoute(async (req, res) => {
    const body: unknown = req.body;
    if (!validFeedback(body) && !validDeferral(body, proposal)) {
      res.status(422).json({ error: "invalid_feedback" });
      return;
    }
    try {
      const result = await locked(async (saved, state, now) => {
        const { sessionId, receipt, wake } = saved;
        if (body.sessionId !== sessionId) return { status: 401, data: { error: "session_mismatch" } };
        if (body.proposalId !== proposal.id || body.expectedRevision !== proposal.revision) {
          return { status: 409, data: { error: "stale_proposal" } };
        }
        if (body.decision === "defer") {
          if (wake?.requestId === body.requestId && wake.wakeAt === body.wakeAt) return { status: 200, data: body };
          if (wake || receipt) return { status: 409, data: { error: "rating_conflict" } };
          if (state !== "pending" || Date.parse(body.wakeAt) <= now) {
            return { status: 409, data: { error: "stale_proposal" } };
          }
          await writeJsonFile(root, file, { ...saved, wake: { ...body, consumedAt: null } });
          return { status: 200, data: body };
        }
        if (wake?.requestId === body.requestId) return { status: 409, data: { error: "rating_conflict" } };
        if (receipt) {
          if (receipt.requestId !== body.requestId || receipt.decision !== body.decision) {
            return { status: 409, data: { error: "rating_conflict" } };
          }
          return { status: 200, data: receipt };
        }
        if (state !== "pending" || wake?.consumedAt === null) return { status: 409, data: { error: "stale_proposal" } };
        const data = { ...body, receivedAt: new Date().toISOString() };
        await writeJsonFile(root, file, { ...saved, receipt: data });
        return { status: 200, data };
      });
      res.status(result.status).json(result.data);
    } catch {
      res.status(503).json({ error: "feedback_unavailable" });
    }
  }));
  return true;
}
