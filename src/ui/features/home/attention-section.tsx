import { ui, relativeTime } from "@ui/app/state.js";
import { navigate } from "@ui/app/router.js";
import { icon } from "@ui/shell/icons.js";
import type { HarnessTask } from "@ui/app/types.js";
import { rowMeta } from "./row-meta.js";
import { attentionGroup, type AttentionSection } from "./selectors.js";

export function Icon({ name, size = 16 }: { name: string; size?: number }) {
  return <span class="icon-slot" aria-hidden="true" dangerouslySetInnerHTML={{ __html: icon(name, size) }} />;
}

function projectName(task: HarnessTask): string | undefined {
  if (!task.projectId) return undefined;
  return ui.data?.projects?.find((project) => project.id === task.projectId)?.name;
}

/** One queue row. The whole row is the button: it opens the ticket, where the action happens. */
export function QueueRow({
  title,
  project,
  detail,
  hot,
  age,
  groupTitle,
  kind,
  iconName,
  onOpen
}: {
  title: string;
  project: string | undefined;
  detail: string;
  hot: boolean;
  age: string;
  groupTitle: string;
  kind: string;
  iconName: string;
  onOpen: () => void;
}) {
  const label = [groupTitle + ": " + title, project, detail, age].filter(Boolean).join(", ");
  return (
    <button class="queue-row" type="button" data-attn={kind} aria-label={label} onClick={onOpen}>
      <span class="queue-glyph"><Icon name={iconName} size={15} /></span>
      <span class="queue-title">
        <b>{title}</b>
        {project ? <span>{project}</span> : null}
      </span>
      <span class="queue-meta">
        <span class={`queue-detail${hot ? " is-hot" : ""}`} title={detail}>
          {hot ? <Icon name="alert-triangle" size={13} /> : null}
          <span class="queue-detail-text">{detail}</span>
        </span>
        <span class="queue-age">{age}</span>
      </span>
      <span class="queue-chev"><Icon name="chevron-right" size={16} /></span>
    </button>
  );
}

export function GroupHead({ id, title, kind, iconName, count }: { id: string; title: string; kind: string; iconName: string; count: number }) {
  return (
    <div class="queue-head" data-attn={kind}>
      <Icon name={iconName} size={16} />
      <h2 id={id}>{title}</h2>
      <span class="queue-count">{count}</span>
    </div>
  );
}

export function AttentionSectionBlock({
  section,
  projectScoped = false
}: {
  section: AttentionSection;
  projectScoped?: boolean;
}) {
  const group = attentionGroup(section.id);
  const headId = `${projectScoped ? "project" : "home"}-section-${section.id}`;
  return (
    <section class="queue-group" aria-labelledby={headId} data-section={section.id} data-attn={group.kind}>
      <GroupHead id={headId} title={group.title} kind={group.kind} iconName={group.icon} count={section.tasks.length} />
      {section.tasks.map((task) => {
        const meta = rowMeta(task, section.id);
        return (
          <QueueRow
            key={task.id}
            title={task.title}
            project={projectScoped ? undefined : projectName(task)}
            detail={meta.label}
            hot={meta.hot}
            age={relativeTime(task.updatedAt)}
            groupTitle={group.title}
            kind={group.kind}
            iconName={group.icon}
            onOpen={() => navigate("task", task.id)}
          />
        );
      })}
    </section>
  );
}
