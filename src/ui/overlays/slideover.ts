import { $, escapeHtml } from "@ui/shell/dom.js";
import { icon } from "@ui/shell/icons.js";
import { bindDialogDismiss } from "./dialog.ts";
import { renderMarkdown } from "@ui/shared/lib/markdown.js";

const dlg = (): HTMLDialogElement => $("#slideDialog") as HTMLDialogElement;

function panel(): HTMLElement {
  const d = dlg();
  let slot = d.querySelector<HTMLElement>(".slideover-panel");
  if (!slot) {
    d.innerHTML = `<div class="slideover-panel"></div>`;
    slot = d.querySelector<HTMLElement>(".slideover-panel")!;
    bindDialogDismiss(d);
  }
  return slot;
}

function open(html: string): void {
  const d = dlg();
  panel().innerHTML = html;
  if (!d.open) d.showModal();
}

function close(): void {
  dlg().close();
  panel().innerHTML = "";
}

export function setWorkflowChoices(workflows: Array<{ id: string; name: string }>): void {
  (window as unknown as { __harnessWorkflows?: Array<{ id: string; name: string }> }).__harnessWorkflows = workflows;
}

export async function openArtifactViewer(url: string, title?: string): Promise<void> {
  const label = title ?? url.split("/").pop() ?? "Artifact";
  open(`
    <div class="head">
      <h2>${escapeHtml(label)}</h2>
      <button class="btn btn-ghost btn-icon" id="closeSlide">${icon("x", 14)}</button>
    </div>
    <div class="body artifact-body">
      <div class="artifact-loading muted">Loading…</div>
    </div>
  `);
  $("#closeSlide")?.addEventListener("click", close);

  const body = $(".artifact-body");
  if (!body) return;

  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Failed to load artifact (${res.status})`);
    const text = await res.text();
    const isMarkdown = label.endsWith(".md") || text.trimStart().startsWith("#");
    body.innerHTML = isMarkdown
      ? `<div class="message-body">${renderMarkdown(text)}</div>`
      : `<pre class="artifact-raw mono">${escapeHtml(text)}</pre>`;
  } catch (err) {
    body.innerHTML = `<div class="artifact-error">${escapeHtml((err as Error).message)}</div>`;
  }
}