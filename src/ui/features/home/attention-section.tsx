import { ui, relativeTime, liveness } from "@ui/app/state.js";
import { navigate } from "@ui/app/router.js";
import { icon } from "@ui/shell/icons.js";
import { MergeRequestChip } from "@ui/shared/components/task-chips.js";
import type { HarnessTask } from "@ui/app/types.js";
import { mergeAttentionState, type AttentionSection, type AttentionSectionId } from "./selectors.js";

function Icon({ name, size = 16 }: { name: string; size?: number }) {
  return <span dangerouslySetInnerHTML={{ __html: icon(name, size) }} />;
}

function projectName(task: HarnessTask): string | undefined {
  if (!task.projectId) return undefined;
  return ui.data?.projects?.find((project) => project.id === task.projectId)?.name;
}

function rowMeta(task: HarnessTask, sectionId: AttentionSectionId): {
  label: string;
  tone: string;
} {
  if (sectionId === "artifact_review") {
    const version = task.artifactHandoff?.version;
    return { label: version ? `Deliverable v${version} needs review` : "Deliverable needs review", tone: "awaiting" };
  }
  if (sectionId === "plan_review") {
    const version = task.workflowRun?.planDecision?.version;
    return { label: version ? `Plan v${version} needs review` : "Plan needs review", tone: "awaiting" };
  }
  if (sectionId === "forge_review") {
    const state = task.forgeReview?.status;
    if (state === "changes_requested_unverified") {
      return { label: "Changes requested · revision unverified", tone: "blocked" };
    }
    if (state === "changes_requested_stale") {
      return { label: "Changes requested on a previous revision", tone: "awaiting" };
    }
    if (state === "unknown") return { label: "Could not verify forge readiness", tone: "blocked" };
    if (state === "changes_requested") return { label: "Changes requested", tone: "blocked" };
    return { label: "Ready for review", tone: "awaiting" };
  }
  if (sectionId === "merge") {
    const state = mergeAttentionState(task);
    return { label: state.label, tone: state.tone };
  }
  if (sectionId === "stalled") {
    const live = liveness(task);
    return { label: live?.text ?? "Stalled", tone: "stalled" };
  }
  if (sectionId === "blocked") {
    return { label: task.blockedReason?.trim() || "Blocked", tone: "blocked" };
  }
  if (sectionId === "resumable") {
    return { label: task.pausedAt ? "Paused" : "Interrupted", tone: "resumable" };
  }
  if (sectionId === "awaiting") {
    return { label: "Needs reply", tone: "awaiting" };
  }
  const live = liveness(task);
  return { label: live?.text ?? "Running", tone: "running" };
}

function AttentionRow({
  task,
  sectionId,
  showProject = true
}: {
  task: HarnessTask;
  sectionId: AttentionSectionId;
  showProject?: boolean;
}) {
  const project = showProject ? projectName(task) : undefined;
  const meta = rowMeta(task, sectionId);

  return (
    <button
      class="home-attention-row"
      type="button"
      data-tone={meta.tone}
      onClick={() => navigate("task", task.id)}
    >
      <span class="home-attention-main">
        <strong class="home-attention-title">{task.title}</strong>
        <span class="home-attention-meta">
          {project ? <span class="home-attention-project">{project}</span> : null}
          {task.mergeRequest && sectionId === "merge" ? (
            <MergeRequestChip mergeRequest={task.mergeRequest} />
          ) : null}
          <span class={`merge-state merge-state-${meta.tone}`} data-tone={meta.tone}>
            {meta.tone === "closed" || meta.tone === "blocked" || meta.tone === "stalled" ? (
              <Icon name="alert-triangle" size={12} />
            ) : null}
            {meta.label}
          </span>
          <span class="muted">{relativeTime(task.updatedAt)}</span>
        </span>
      </span>
      <Icon name="chevron-right" size={16} />
    </button>
  );
}

export function AttentionSectionBlock({
  section,
  focused = false,
  projectScoped = false
}: {
  section: AttentionSection;
  focused?: boolean;
  projectScoped?: boolean;
}) {
  const groupByProject = section.id === "forge_review" && !projectScoped;
  const projects = ui.data?.projects ?? [];
  const groups = new Map<string | undefined, HarnessTask[]>();
  if (groupByProject) {
    for (const task of section.tasks) {
      const group = groups.get(task.projectId) ?? [];
      group.push(task);
      groups.set(task.projectId, group);
    }
  }

  return (
    <section
      class={`home-attention${focused ? " is-focused" : ""}`}
      id={projectScoped ? `project-section-${section.id}` : `home-section-${section.id}`}
      data-section={section.id}
    >
      <div class="project-section-head">
        <h2>{section.title}</h2>
        <span class="muted">{section.tasks.length}</span>
      </div>
      {groupByProject ? (
        <div class="home-attention-list">
          {[...groups].map(([projectId, tasks]) => {
            const project = projects.find((entry) => entry.id === projectId);
            return (
              <div class="home-attention-list forge-review-group" key={projectId ?? "unassigned"}>
                <h3>
                  {project ? (
                    <button class="ticket-link" type="button" onClick={() => navigate("project", project.id)}>
                      {project.name}
                    </button>
                  ) : "Unassigned"}
                </h3>
                <div class="home-attention-list">
                  {tasks.map((task) => (
                    <AttentionRow key={task.id} task={task} sectionId={section.id} showProject={false} />
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <div class="home-attention-list">
          {section.tasks.map((task) => (
            <AttentionRow key={task.id} task={task} sectionId={section.id} showProject={!projectScoped} />
          ))}
        </div>
      )}
    </section>
  );
}
