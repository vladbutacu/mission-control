import { PrRefresh } from "../../pr-refresh.js";
import { useState } from "preact/hooks";
import { relativeTime, ui } from "@ui/app/state.js";
import { taskPmStatus } from "@ui/app/task-status.js";
import type { HarnessTask } from "@ui/app/types.js";
import { EditDialog } from "@ui/shared/components/edit-dialog.js";
import { icon } from "@ui/shell/icons.js";
import { errorToast, toast } from "@ui/overlays/toast.js";
import { PlanReviewPanel } from "./plan-review.js";
import { pmStatusLabel } from "../../header.js";
import { useLinkedIssue } from "../../linked-issue.js";
import { IssueDetails } from "@ui/shared/components/issue-details.js";

function Glyph({ name }: { name: string }) {
  return <span class="icon-slot" aria-hidden="true" dangerouslySetInnerHTML={{ __html: icon(name, 14) }} />;
}

async function copyBranch(branch: string) {
  try {
    await navigator.clipboard.writeText(branch);
    toast("Branch copied.");
  } catch {
    errorToast("Couldn’t copy the branch. Select it in Request and details.");
  }
}

export function RequestProperty({ task }: { task: HarnessTask }) {
  const request = task.mergeRequest;
  if (!request) return null;
  const gitlab = request.provider === "gitlab";
  const state = request.mergedAt ? "merged" : request.state;
  return (
    <>
      <dt>{gitlab ? "Merge request" : "Pull request"}</dt>
      <dd>
        <a class="tk-property" href={request.url} target="_blank" rel="noopener noreferrer">
          <Glyph name={state === "merged" ? "merge" : "pull-request"} />
          {`${gitlab ? "MR" : "PR"} #${request.number}`}
          {state ? <span class="tk-request-state" data-state={state}>{state[0]!.toUpperCase() + state.slice(1)}</span> : null}
          <Glyph name="external-link" />
        </a>
      </dd>
    </>
  );
}

export function TicketProperties({ task }: { task: HarnessTask }) {
  const [open, setOpen] = useState(false);
  const issue = useLinkedIssue(task.upstream && !task.upstream.closedAt ? task.id : undefined);
  const project = ui.data?.projects?.find(p => p.id === task.projectId);
  const repo = task.repoPath?.split("/").filter(Boolean).at(-1);
  const approved = task.workflowRun?.planDecision?.status === "approved";
  const status = taskPmStatus(task);
  return (
    <div class="tk-properties">
      {!approved ? <PlanReviewPanel task={task} /> : null}
      <section class="tk-facts" aria-label="Properties">
        <h3 class="tk-h">Properties</h3>
        <dl class="tk-dl">
          <dt>Status</dt>
          <dd><span class={`tk-property tk-board is-${status}`}><i />{pmStatusLabel(status)}</span></dd>
          {!!issue?.labels?.length && <>
            <dt>Labels</dt>
            <dd class="row">{issue.labels.map(label => <span class="badge" key={label}>{label}</span>)}</dd>
          </>}
          {issue?.priority && !issue.labels.includes(issue.priority) && <>
            <dt>Priority</dt><dd>{issue.priority}</dd>
          </>}
          {issue && <IssueDetails row={issue} compact />}
          {project ? <>
            <dt>Project</dt>
            <dd><a class="tk-property" href={`#/project/${encodeURIComponent(project.id)}`}><Glyph name="folder" /><span>{project.name}</span></a></dd>
          </> : null}
          {repo && repo !== project?.name ? <>
            <dt>Repository</dt><dd><span class="tk-property"><Glyph name="package" />{repo}</span></dd>
          </> : null}
          <dt>Created</dt>
          <dd><time class="tk-property" dateTime={task.createdAt} title={new Date(task.createdAt).toLocaleString()}>
            <Glyph name="clock" />{relativeTime(task.createdAt)}
          </time></dd>
          {task.branch ? <>
            <dt>Branch</dt>
            <dd><button type="button" class="tk-property" title={task.branch} aria-label={`Copy branch ${task.branch}`}
              onClick={() => void copyBranch(task.branch!)}>
              <Glyph name="git-branch" /><span class="mono">{task.branch}</span><Glyph name="copy" />
            </button></dd>
          </> : null}
          <RequestProperty task={task} />
          <PrRefresh task={task} />
          {approved ? <>
            <dt>Plan</dt>
            <dd><button type="button" class="tk-property" aria-haspopup="dialog" onClick={() => setOpen(true)}>
              <Glyph name="plan" />Approved plan<Glyph name="chevron-right" />
            </button></dd>
          </> : null}
        </dl>
      </section>
      {approved ? <EditDialog open={open} readOnly title="Approved plan" onClose={() => setOpen(false)}>
        {open ? <PlanReviewPanel task={task} inDialog /> : null}
      </EditDialog> : null}
    </div>
  );
}
