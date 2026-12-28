// @vitest-environment happy-dom
/* global document, HTMLButtonElement */
import { render } from "preact";
import { act } from "preact/test-utils";
import { expect, it } from "vitest";
import type { JobReview } from "../src/shared/job-review.ts";
import { ui } from "../src/ui/app/state.ts";
import type { AppState } from "../src/ui/app/types.ts";
import { renderHomeView, updateHomeView } from "../src/ui/features/home/page.tsx";

it("counts background jobs alongside tasks and opens the selected review from its attention row", () => {
  const project = "Example · " + "long project name ".repeat(20).trim();
  const reviews = [
    { id: "global", jobId: "clickup-ticket-sync", label: "clickup ticket sync" },
    { id: "scoped", jobId: "cleanup", projectId: "p1", label: `${project} · cleanup` }
  ];
  const root = document.createElement("main");
  root.id = "viewContent";
  document.body.append(root);
  const previous = ui.data;
  const opened: JobReview[] = [];
  const record = (event: Event) => opened.push((event as CustomEvent<JobReview>).detail);
  document.addEventListener("harness:open-job", record);
  try {
    ui.data = {
      tasks: [{ id: "t1", title: "Publish", blockedReason: "Missing approval", updatedAt: "2026-01-01T00:00:00Z" }],
      projects: [{ id: "p1", name: project }],
      jobReviews: reviews
    } as AppState;
    act(renderHomeView);
    expect(root.querySelector(".home-head-count")?.textContent).toBe("3");
    expect(root.querySelector('.queue-group[data-attn="blocked"] .queue-count')?.textContent).toBe("1");
    const group = root.querySelector('.queue-group[data-attn="review"]');
    expect(group?.querySelector(".queue-count")?.textContent).toBe("2");
    expect(group?.querySelector("h2")?.textContent).toBe("Review background job");
    const rows = group!.querySelectorAll<HTMLButtonElement>('button.queue-row[data-attn="review"]');
    expect(rows).toHaveLength(2);
    expect(rows[1].querySelector(".queue-title b")?.textContent).toBe("cleanup");
    expect(rows[1].querySelector(".queue-title span")?.textContent).toBe(project);
    expect(rows[1].getAttribute("aria-label")).toBe(`Review background job: cleanup, ${project}`);
    expect(rows[0].getAttribute("aria-label")).toBe("Review background job: clickup ticket sync");
    rows.forEach(row => {
      expect(row.querySelector(".queue-glyph svg")).not.toBeNull();
      expect(row.tabIndex).toBe(0);
    });
    rows[1].click();
    rows[0].click();
    expect(opened).toEqual([reviews[1], reviews[0]]);

    ui.data.jobReviews = [];
    act(updateHomeView);
    expect(root.querySelector(".home-head-count")?.textContent).toBe("1");
    expect(root.querySelector('.queue-group[data-attn="review"]')).toBeNull();
  } finally {
    document.removeEventListener("harness:open-job", record);
    render(null, root);
    root.remove();
    ui.data = previous;
  }
});
