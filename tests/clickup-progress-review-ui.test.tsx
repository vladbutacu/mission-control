// @vitest-environment happy-dom
/* global document, HTMLInputElement */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { expect, it, vi } from "vitest";
import { ClickUpProgressReview } from "../src/ui/features/tasks/detail/clickup-progress-review.tsx";

const api = vi.hoisted(() => vi.fn());
vi.mock("@ui/data/api.js", () => ({ api }));

it("reviews selected milestones, posts the edit once and recovers a pending receipt after reopening", async () => {
  const root = document.createElement("main");
  document.body.append(root);
  const receipt = { attempt: "review", connectionId: "account" };
  const url = "https://app.clickup.com/t/abc?comment=7";
  const comments: unknown[] = [];
  api.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path.endsWith("/pending/42")) return comments.length ? receipt : null;
    if (path.endsWith("/preview")) return { ...receipt, taskId: "42", workspace: "Studio", listId: "11",
      listName: "Bugs", target: "abc", targetName: "Export", targetUrl: "https://app.clickup.com/t/abc",
      milestones: ["Started"], milestoneOptions: ["Started", "Merged"], mentions: [], comment: "Export\n\n• Started" };
    if (path.endsWith("/submit")) {
      comments.push(JSON.parse(String(init?.body)));
      return { state: "pending" };
    }
    if (path.endsWith("/reconcile")) return JSON.parse(String(init?.body)).confirmCommentId === "7"
      ? { state: "verified", url } : { state: "candidate", commentId: "7", url };
    throw Error("Unexpected request");
  });
  const mount = () => act(async () => render(h(ClickUpProgressReview, { taskId: "42" }), root));
  const click = (label: string) => act(async () => {
    const button = [...root.querySelectorAll("button")].find(node => node.textContent?.trim() === label);
    expect(button, label).toBeDefined();
    button!.click();
  });
  try {
    await mount();
    await click("Review progress comment");
    expect(root.textContent).toContain("Studio");
    expect(root.textContent).toContain("Bugs");
    await act(async () => root.querySelectorAll<HTMLInputElement>("fieldset input")[1]!.click());
    const body = root.querySelector("textarea")!;
    expect(body.value).toContain("Merged");
    await act(async () => {
      body.value = "Export merged. Verification pending.";
      body.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click("Post comment");
    expect(comments).toHaveLength(0);
    await act(async () => root.querySelectorAll<HTMLInputElement>('input[type="checkbox"]').item(2)!.click());
    await click("Post comment");
    expect(comments).toEqual([expect.objectContaining({ ...receipt, text: "Export merged. Verification pending.", confirm: true, authorize: true })]);
    await act(async () => render(null, root));
    await mount();
    await vi.waitFor(() => expect(root.textContent).toContain("Reconcile pending comment"));
    await click("Reconcile pending comment");
    expect(root.textContent).not.toContain("Open ClickUp comment");
    expect(root.querySelector("a")?.href).toBe(url);
    await click("Confirm this is the posted comment");
    expect(root.textContent).toContain("Open ClickUp comment");
    expect(root.querySelector("a")?.href).toBe(url);
    expect(comments).toHaveLength(1);
  } finally {
    render(null, root);
    root.remove();
  }
});
