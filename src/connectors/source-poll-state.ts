import { readJsonFile, updateJsonFile } from "../core/infra/fs.ts";
import { getConnection } from "./store.ts";
import { automationSources, type AutomationSource } from "./automation-sources.ts";

const file = "data/state/source-poll.json";
export const POLL_INTERVAL = 5 * 60_000;

export interface SourcePollStatus {
  source: string;
  revision: string;
  nextCheckAt: string;
  lastAttemptAt?: string;
  lastSuccessAt?: string;
  retryAt?: string;
  state: "waiting" | "partial" | "failed" | "paused";
  message?: string;
}

export interface PollProgress { scan: string; offset: number; failures: number }

export interface StoredStatus extends SourcePollStatus {
  processing?: PollProgress;
  connectionId: string;
  account: string;
  since: number;
}

export async function pollState(root: string, source: AutomationSource) {
  const rows = (await readJsonFile<StoredStatus[]>(root, file, [])).filter(row =>
    row.connectionId === source.connectionId && row.account === source.account && row.source === source.source &&
    row.since === source.since);
  if (!rows.length) return undefined;
  const latest = [...rows].sort((a, b) => Date.parse(b.lastAttemptAt ?? "") - Date.parse(a.lastAttemptAt ?? ""))[0]!;
  const current = rows.find(row => row.revision === source.revision);
  const maxDate = (field: "lastSuccessAt" | "retryAt" | "nextCheckAt") =>
    rows.flatMap(row => row[field] ? [row[field]!] : []).sort().at(-1);
  const { processing: _processing, ...history } = latest;
  return { ...history, revision: source.revision, ...(current?.processing && { processing: current.processing }),
    ...(maxDate("lastSuccessAt") && { lastSuccessAt: maxDate("lastSuccessAt")! }),
    ...(maxDate("retryAt") && { retryAt: maxDate("retryAt")! }),
    ...(maxDate("nextCheckAt") && { nextCheckAt: maxDate("nextCheckAt")! }) };
}

export async function savePollState(root: string, source: AutomationSource, status: SourcePollStatus & { processing?: PollProgress }) {
  await updateJsonFile<StoredStatus[]>(root, file, [], rows => {
    const next = rows.filter(row => row.connectionId !== source.connectionId || row.source !== source.source || row.revision !== source.revision || row.account !== source.account);
    return [...next, { ...status, connectionId: source.connectionId, account: source.account, since: source.since }];
  });
}

export async function readPollStatus(root: string, connectionId: string): Promise<SourcePollStatus[]> {
  const connection = await getConnection(root, connectionId);
  if (!connection || connection.status !== "connected") return [];
  const sources = await automationSources(root, connection);
  const { listAutonomyJobs } = await import("../autonomy/jobs.ts");
  const job = (await listAutonomyJobs(root)).find(row => row.id === "source-issue-poll");
  const scheduled = job?.nextRunAt ? Date.parse(job.nextRunAt) : Date.now();
  return Promise.all(sources.map(async source => {
    const stored = await pollState(root, source);
    const paused = source.paused || job?.status !== "active" || job.runMode !== "automatic";
    const next = Math.max(Number.isFinite(scheduled) ? scheduled : Date.now(),
      Date.parse(stored?.nextCheckAt ?? "") || 0, Date.parse(stored?.retryAt ?? "") || 0);
    return {
      source: source.source, revision: source.revision, nextCheckAt: new Date(next).toISOString(),
      state: paused ? "paused" : stored?.state ?? "waiting",
      ...(stored?.lastAttemptAt && { lastAttemptAt: stored.lastAttemptAt }),
      ...(stored?.lastSuccessAt && { lastSuccessAt: stored.lastSuccessAt }),
      ...(stored?.retryAt && { retryAt: stored.retryAt }),
      ...(stored?.message && { message: stored.message })
    };
  }));
}
