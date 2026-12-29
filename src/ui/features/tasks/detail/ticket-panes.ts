import { ui } from "@ui/app/state.js";
import { closePane, initialPanes, selectPane, swapPanes, ticketFrameUrl } from "./panes-state.js";
import "./ticket-panes.css";

const embedded = typeof window !== "undefined" && window.parent !== window && new URLSearchParams(window.location.search).get("ticketPane") === "1";

if (embedded) {
  document.documentElement.classList.add("ticket-pane-embed");
  const original = window.location.hash;
  window.addEventListener("hashchange", () => {
    if (window.location.hash !== original) window.location.replace(original);
  });
}

export function isTicketPane() {
  return embedded;
}

function button(label: string, action: () => void): HTMLButtonElement {
  const element = document.createElement("button");
  element.type = "button";
  element.className = "btn btn-sm";
  element.textContent = label;
  element.addEventListener("click", action);
  return element;
}

function ticketLabel(id: string): string {
  const task = ui.data?.tasks.find(entry => entry.id === id);
  const project = ui.data?.projects?.find(entry => entry.id === task?.projectId);
  return [project?.name ?? "No project", task?.title ?? "Ticket", id.slice(0, 8)].join(" · ");
}

export function openTicketPanes(first: string): void {
  if (embedded || document.querySelector(".ticket-panes-dialog")) return;
  let panes = initialPanes(first);
  const dialog = document.createElement("dialog");
  dialog.className = "ticket-panes-dialog";
  dialog.setAttribute("aria-label", "Ticket workspace");
  const toolbar = document.createElement("div");
  toolbar.className = "ticket-panes-toolbar";
  const select = document.createElement("select");
  select.className = "input";
  select.setAttribute("aria-label", "Choose another ticket");
  const placeholder = document.createElement("option");
  placeholder.value = "";
  placeholder.textContent = "Choose a ticket";
  select.append(placeholder);
  for (const task of ui.data?.tasks ?? []) {
    const option = document.createElement("option");
    option.value = task.id;
    option.textContent = ticketLabel(task.id);
    select.append(option);
  }
  const tabs = document.createElement("div");
  tabs.className = "ticket-panes-tabs";
  tabs.setAttribute("aria-label", "Visible ticket");
  const body = document.createElement("div");
  body.className = "ticket-panes-body";
  const views = new Map<string, { section: HTMLElement; tab: HTMLButtonElement }>();

  function closeTicket(id: string) {
    if (!panes.second) return;
    panes = closePane(panes, id === panes.first ? "first" : "second");
    update();
    select.focus();
  }

  function update() {
    const ids = panes.second ? [panes.first, panes.second] : [panes.first];
    for (const [id, view] of views) {
      if (!ids.includes(id)) {
        view.section.remove();
        view.tab.remove();
        views.delete(id);
      }
    }
    for (const [index, id] of ids.entries()) {
      if (!id) continue;
      let view = views.get(id);
      if (!view) {
        const section = document.createElement("section");
        section.className = "ticket-panes-view";
        const heading = document.createElement("div");
        heading.className = "ticket-panes-heading";
        const label = document.createElement("span");
        label.textContent = ticketLabel(id);
        const dismiss = button("Close pane", () => closeTicket(id));
        dismiss.setAttribute("aria-label", "Close " + ticketLabel(id));
        heading.append(label, dismiss);
        const frame = document.createElement("iframe");
        frame.title = ticketLabel(id);
        frame.src = ticketFrameUrl(id);
        frame.addEventListener("focus", () => activate(id));
        section.append(heading, frame);
        const tab = button(ticketLabel(id), () => activate(id));
        body.append(section);
        tabs.append(tab);
        view = { section, tab };
        views.set(id, view);
      }
      const active = panes.active === (index === 0 ? "first" : "second");
      view.section.style.order = String(index);
      view.section.dataset["active"] = String(active);
      view.tab.style.order = String(index);
      view.tab.setAttribute("aria-pressed", String(active));
    }
    for (const option of select.options) option.disabled = ids.includes(option.value);
    select.disabled = Boolean(panes.second);
    add.disabled = Boolean(panes.second);
    for (const view of views.values()) {
      const dismiss = view.section.querySelector("button");
      if (dismiss) dismiss.disabled = !panes.second;
    }
    swap.disabled = !panes.second;
    closeActive.disabled = !panes.second;
    tabs.hidden = !panes.second;
  }

  function activate(id: string) {
    panes = selectPane(panes, id);
    update();
  }

  const add = button("Open second ticket", () => {
    if (!select.value) return;
    activate(select.value);
    select.value = "";
  });
  const swap = button("Swap panes", () => {
    panes = swapPanes(panes);
    update();
  });
  const closeActive = button("Close active pane", () => {
    closeTicket(panes.active === "first" ? panes.first : panes.second!);
  });
  const close = button("Close workspace", () => dialog.close());
  toolbar.append(select, add, swap, closeActive, close);
  dialog.append(toolbar, tabs, body);
  dialog.addEventListener("close", () => {
    dialog.remove();
    views.clear();
  }, { once: true });
  document.body.append(dialog);
  update();
  dialog.showModal();
}
