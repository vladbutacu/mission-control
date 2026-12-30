import type { IssueRelation } from "../../../connectors/issue-readiness.ts";
import { ticketLink } from "../ticket-link.js";

export interface Row {
  key: string;
  source: string;
  number: string;
  title: string;
  url: string;
  labels: string[];
  priority?: string;
  updatedAt?: string;
  checkedAt: string;
  stale: boolean;
  connectionId: string;
  startKey: string;
  readiness: "ready" | "blocked" | "unverified";
  blockers: IssueRelation[];
  cycle: boolean;
  directDependents: number;
  integrationNotes: string[];
  description?: string;
  projectName?: string;
  defaultProjectName?: string;
  overrideProjectId?: string;
  automationReason?: string;
  taskId?: string;
  ambiguousLink?: boolean;
}

function Blocker({ row, blocker }: { row: Row; blocker: IssueRelation }) {
  const href = blocker.url && ticketLink(row.source, blocker.url)?.url;
  return <span>{href ? <a href={href} target="_blank" rel="noopener noreferrer">#{blocker.id}</a>
    : "Inaccessible blocker"} · {blocker.state}</span>;
}

export function IssueDetails({ row, compact = false }: { row: Row; compact?: boolean }) {
  if (compact) {
    const blockers = row.blockers?.filter(blocker => blocker.state === "open") ?? [];
    return <>
      {(row.cycle || blockers.length > 0) && <>
        <dt>Blocked by</dt><dd>
          {row.cycle && <div>Dependency cycle</div>}
          {blockers.map((blocker, index) => <div key={index}><Blocker row={row} blocker={blocker} /></div>)}
        </dd>
      </>}
      {!!row.integrationNotes?.length && <>
        <dt>Integration notes</dt><dd>{row.integrationNotes.map((note, index) => <div key={index}>{note}</div>)}</dd>
      </>}
    </>;
  }
  return <>
    {row.readiness && <div class="backlog-reasons">
      <strong>{row.readiness === "ready" ? "Ready" : row.readiness === "blocked" ? "Blocked" : "Unverified"}</strong>
      {row.cycle && <span>Dependency cycle</span>}
      {!!row.directDependents && <span>{row.directDependents} direct open dependents</span>}
      {row.blockers?.map((blocker, index) => <Blocker key={index} row={row} blocker={blocker} />)}
      {row.readiness === "unverified" && <span>Dependency check needs refresh</span>}
    </div>}
    {(row.description || !!row.integrationNotes?.length) && <details class="backlog-details">
      <summary>Source details</summary>
      {!!row.integrationNotes?.length && <div><strong>Integration notes</strong>
        {row.integrationNotes.map((note, index) => <div key={index}>{note}</div>)}</div>}
      {row.description && <pre>{row.description}</pre>}
    </details>}
  </>;
}
