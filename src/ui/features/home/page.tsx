import { render } from "preact";
import { useEffect } from "preact/hooks";

import { ui } from "@ui/app/state.js";
import { navigate } from "@ui/app/router.js";
import { $ } from "@ui/shell/dom.js";
import { attentionFocusIds, attentionSections } from "./selectors.js";
import { AttentionSectionBlock } from "./attention-section.js";
import { SetupChecklist } from "./setup-checklist.js";
import { NotificationControl } from "./notification-control.js";
import { ReviewInbox } from "./review-inbox.js";
import { ProviderConditionInbox } from "./provider-condition-inbox.js";

let homeHost: HTMLElement | null = null;

function HomeView() {
  const projects = ui.data?.projects ?? [];
  const sections = attentionSections(ui.data?.tasks ?? []);
  const focusIds = attentionFocusIds(ui.tasksFilter);
  const total = sections.reduce((sum, section) => sum + section.tasks.length, 0);

  useEffect(() => {
    if (focusIds.size === 0) return;
    const first = sections.find((section) => focusIds.has(section.id));
    if (!first) return;
    document.getElementById(`home-section-${first.id}`)?.scrollIntoView({
      behavior: "smooth",
      block: "start"
    });
  }, [ui.tasksFilter, sections.map((s) => s.id).join(",")]);

  return (
    <div class="view intake-view" id="homeView">
      <div class="intake-layout">
        <header class="intake-header">
          <div>
            <h1 class="view-title">Needs attention</h1>
          </div>
          <div class="home-attention-header-actions">
            <NotificationControl />
            {total > 0 ? <span class="badge">{total}</span> : null}
          </div>
        </header>

        <SetupChecklist hasProjects={projects.length > 0} />

        {sections.length ? (
          sections.map((section) => (
            <AttentionSectionBlock
              key={section.id}
              section={section}
              focused={focusIds.has(section.id)}
            />
          ))
        ) : (
          <div class="empty-state home-clear">
            <h3>All clear</h3>
            <p>Nothing needs attention right now. Open a project in the sidebar to create a ticket.</p>
          </div>
        )}
        <ReviewInbox />
        <ProviderConditionInbox />
      </div>
    </div>
  );
}

function mountHome(): void {
  const root = $("#viewContent");
  if (!root) return;
  homeHost = root;
  render(<HomeView />, root);
}

export function updateHomeView(): void {
  if (!homeHost || !$("#homeView")) {
    renderHomeView();
    return;
  }
  render(<HomeView />, homeHost);
}

export function renderHomeView(): void {
  mountHome();
}

export function focusIntakeInput(): void {
  const firstProject = ui.data?.projects?.[0];
  if (firstProject) navigate("project", firstProject.id);
}
