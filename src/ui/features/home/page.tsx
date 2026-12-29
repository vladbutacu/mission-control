import { QueueHistory } from "./priority-controls.js";
import { PriorityRows } from "./priority-rows.js";
import { openSam } from "@ui/shell/sam-rail.js";
import { warningsStale } from "./tool-conditions.js";
import { backlogCounts, importsUnavailable } from "@ui/shell/backlog-counts.js";
import { openSourceGroup, sourceLabel } from "../projects/source-focus.js";
import { render } from "preact";

import { ui } from "@ui/app/state.js";
import { navigate } from "@ui/app/router.js";
import { $ } from "@ui/shell/dom.js";
import { icon } from "@ui/shell/icons.js";
import { RUNNING_MENU_EVENT } from "@ui/shell/running-menu.js";
import { attentionQueue, runningTasks } from "./selectors.js";
import { AttentionSectionBlock, Icon, JobReviewGroup, QueueRow, GroupHead } from "./attention-section.js";
import { SetupChecklist } from "./setup-checklist.js";
import { NotificationControl } from "./notification-control.js";
import { ToolsGroup, useToolConditions } from "./tool-rows.js";

let homeHost: HTMLElement | null = null;

function AllClear({ running }: { running: number }) {
  return (
    <div class="home-clear">
      <span class="home-clear-mark"><Icon name="check" size={18} /></span>
      <div>
        <b>All clear</b>
        {running > 0 ? (
          <button
            type="button"
            class="home-clear-link"
            data-opens-running
            onClick={() => document.dispatchEvent(new Event(RUNNING_MENU_EVENT))}
          >
            <span dangerouslySetInnerHTML={{ __html: icon("spinner", 14, "icon spin") }} />
            {running} running
          </button>
        ) : null}
      </div>
    </div>
  );
}

function HomeView() {
  const projects = ui.data?.projects ?? [];
  const tasks = ui.data?.tasks ?? [];
  const { sections, reviews, tools, sources, total } = attentionQueue(tasks, ui.data?.jobReviews, useToolConditions(), backlogCounts()?.groups);
  const wide = total >= 8;
  // Tools sit between Stalled and Resume in the urgency order.
  const beforeTools = sections.filter((s) => s.id !== "resumable");
  const afterTools = sections.filter((s) => s.id === "resumable");

  return (
    <div class="view intake-view" id="homeView">
      <div class="intake-layout">
        <header class="home-head">
          <h1 class="view-title" id="home-queue-heading" tabIndex={-1}>
            Needs you
            {total > 0 ? <span class="home-head-count">{total}</span> : null}
          </h1>
          <div class="home-head-actions">
            <button type="button" class="home-link" onClick={() => navigate("maintenance")}>Review history</button>
            {ui.assistantEnabled && ui.viewerOrigin && <button class="home-link" type="button" onClick={() => openSam("inbox")}>Sam Inbox</button>}
            <NotificationControl />
          </div>
        </header>

        <SetupChecklist hasProjects={projects.length > 0} />

        <QueueHistory tasks={tasks} />
        {warningsStale() && <div role="status">Tool warnings unavailable. Showing last known results.</div>}
        {importsUnavailable() && <div role="status">Imports unavailable</div>}
        {backlogCounts()?.partial && <div role="status">Import counts incomplete</div>}
        {total > 0 ? (
          <div class={`queue${wide ? " is-wide" : ""}`}>
            {beforeTools.map((section) => <AttentionSectionBlock key={section.id} section={section} />)}
            <JobReviewGroup reviews={reviews} />
            {sources.length > 0 && <section class="queue-group" aria-labelledby="home-section-sources" data-section="sources">
              <GroupHead id="home-section-sources" title="Choose a project" kind="review" iconName="folder" count={sources.length} />
              <PriorityRows section="sources" title="Choose a project" entries={sources}
                identify={group => ({ id: group.id, updatedAt: "" })} label={sourceLabel}
                render={group => <QueueRow title={sourceLabel(group)}
                project={group.account} detail={group.count === 1 ? "1 import" : group.count + " imports"}
                groupTitle="Choose a project" kind="review" iconName="folder" onOpen={() => openSourceGroup(group.id)} />} />
            </section>}
            <ToolsGroup entries={tools} />
            {afterTools.map((section) => <AttentionSectionBlock key={section.id} section={section} />)}
          </div>
        ) : (
          !warningsStale() && !importsUnavailable() && !backlogCounts()?.partial && <AllClear running={runningTasks(tasks, sections).length} />
        )}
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
