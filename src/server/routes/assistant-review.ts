import { randomBytes } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { engineeringSource, type EngineeringGrant } from "../../assistant/engineering-source.ts";
import { safeRootPath } from "../../core/infra/fs.ts";
import { uuid, validEngineeringChoice, type EngineeringChoice } from "../../shared/assistant-simulation.ts";

function enrollment(root: string): EngineeringGrant | null {
  if (process.env["HARNESS_SAM_ENGINEERING"] !== "1" || process.env["HARNESS_SAM_SIMULATION"] !== "1" ||
      process.env["HARNESS_SAM_FEEDBACK"] !== "1") return null;
  try {
    const file = safeRootPath(root, "data/state/sam-engineering.json");
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > 1024) return null;
    const grant: EngineeringGrant = JSON.parse(readFileSync(file, "utf8"));
    const ids = [grant.enrollment, grant.resource, grant.projectId, grant.taskId];
    if (Object.keys(grant).length !== 6 || !ids.every(uuid) || new Set(ids).size !== 4 ||
        !Number.isSafeInteger(grant.generation) || grant.generation < 1 ||
        !Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= Date.now()) return null;
    return grant;
  } catch {
    return null;
  }
}

type Mapping = {
  sessionId: string;
  checkpoint: string;
  choice: EngineeringChoice;
  expires: number;
  projectId: string;
  taskId: string;
  project: string;
  generation: number;
  workflowDigest: string;
};

export function reviewProjection(root: string) {
  const current = () => enrollment(root);
  let reader: ReturnType<typeof engineeringSource> | undefined;

  async function read(cancellation?: AbortSignal) {
    const grant = current();
    if (!grant) return;
    const source = reader ??= engineeringSource(root, current, "code-feature");
    const { enrollment, resource, generation } = grant;
    const timeout = AbortSignal.timeout(5000);
    const deadline = cancellation ? AbortSignal.any([timeout, cancellation]) : timeout;
    const attempt = () => source.read({ enrollment, resource, generation, limit: 1, deadlineMs: 5000 }, deadline);
    let result = await attempt();
    // A daemon write can briefly hold the task lock. Only retry the read, never the user's operation.
    for (const wait of [20, 40, 80, 160, 320]) {
      if (result.state !== "blocked" || result.reason !== "retry") break;
      await delay(wait, undefined, { signal: deadline });
      result = await attempt();
    }
    if (result.state === "blocked" && result.reason === "retry") throw Error("Review temporarily unavailable");
    if (result.state !== "complete" || !isDeepStrictEqual(grant, current())) return;
    const item = result.items[0];
    if (!item) return;
    return { grant, item, checkpoint: result.checkpoint };
  }
  return { current, read };
}

// The feedback lock serializes issuing and consuming the single simulator mapping.
export function reviewNavigation(root: string) {
  const projection = reviewProjection(root);
  let pending: Mapping | undefined;

  async function waiting(cancellation?: AbortSignal) {
    const result = await projection.read(cancellation);
    if (!result) return;
    const { grant, item } = result;
    const { enrollment, resource, generation } = grant;
    if (item.payload.status !== "in_review" || item.payload.reason !== "awaiting_review") return;
    return { projectId: grant.projectId, taskId: grant.taskId, target: resource, revision: item.revision, checkpoint: result.checkpoint,
      project: enrollment, generation, workflowDigest: item.payload.workflowDigest };
  }

  async function choice(sessionId: string) {
    const signal = await waiting();
    if (!signal) {
      pending = undefined;
      return;
    }
    const now = Date.now();
    if (!pending || pending.sessionId !== sessionId || pending.checkpoint !== signal.checkpoint || pending.expires <= now) {
      pending = {
        projectId: signal.projectId, taskId: signal.taskId,
        project: signal.project, generation: signal.generation, workflowDigest: signal.workflowDigest,
        sessionId, checkpoint: signal.checkpoint, expires: now + 120_000,
        choice: { source: "engineering", target: signal.target, revision: signal.revision,
          mapping: randomBytes(32).toString("hex") },
      };
    }
    return pending.choice;
  }

  function match(sessionId: string, value: EngineeringChoice) {
    if (pending && pending.sessionId === sessionId && pending.expires > Date.now() &&
        isDeepStrictEqual(pending.choice, value)) return pending;
    return undefined;
  }

  async function verify(sessionId: string, value: EngineeringChoice, consume = false, cancellation?: AbortSignal) {
    const token = match(sessionId, value);
    if (!token) return;
    if (consume) pending = undefined;
    const signal = await waiting(cancellation);
    cancellation?.throwIfAborted();
    if (signal && token.expires > Date.now() && token.checkpoint === signal.checkpoint) return signal;
    pending = undefined;
    return;
  }

  async function open(sessionId: string, input: unknown) {
    if (!input || typeof input !== "object" || Object.keys(input).length !== 3 ||
        !("version" in input) || input.version !== 1 || !("sessionId" in input) || !uuid(input.sessionId) ||
        !("choice" in input) || !validEngineeringChoice(input.choice)) {
      return { status: 422, data: { error: "invalid_navigation" } };
    }
    if (input.sessionId !== sessionId) return { status: 401, data: { error: "session_mismatch" } };
    const stale = { status: 409, data: { error: "stale_review" } };
    const signal = await verify(sessionId, input.choice, true);
    if (!signal) return stale;
    return { status: 200, data: { taskId: signal.taskId } };
  }

  return { choice, open, match, verify };
}
