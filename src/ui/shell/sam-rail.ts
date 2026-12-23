import { simulationActive } from "@ui/app/assistant-capability.js";
import { ui } from "@ui/app/state.js";
import { navigate } from "@ui/app/router.js";
import { viewerOrigin, viewerUrl } from "@ui/app/assistant-host.js";
import "./sam-rail.css";

let origin: string | null;
let recent: HTMLIFrameElement | undefined;
let ready: Window | null = null;
let pending: string | undefined;
let selected = "";
let count = 0;
let appearance: MutationObserver | undefined;
let dimensions: ResizeObserver | undefined;

function layout() {
  if (origin && ready && ready === main()) ready.postMessage({
    type: "sam-layout", collapsed: !recent?.offsetHeight
  }, origin);
}

function main() {
  return document.querySelector<HTMLIFrameElement>("#viewContent iframe.sam-frame")?.contentWindow;
}

function update() {
  if (!origin || !recent) return;
  const active = ui.view === "assistant" ? selected : "";
  recent.contentWindow?.postMessage({ type: "sam-active", selected: active,
    light: document.documentElement.dataset["theme"] === "light" }, origin);
  const link = document.querySelector<HTMLElement>('#appRail [data-view="assistant"]');
  if (!link) return;
  link.classList.toggle("active", ui.view === "assistant" && (!active || active === "today" || active === "schedule" || active === "memory" || active === "inbox"));
  let badge = link.querySelector(".count");
  if (count && !badge) {
    badge = document.createElement("span");
    badge.className = "count";
    link.append(badge);
  }
  if (badge && !count) badge.remove();
  else if (badge) badge.textContent = String(count);
  link.setAttribute("aria-label", count ? "Assistant, " + count + " in Inbox" : "Assistant");
}

function restorable(destination: unknown): destination is string {
  return typeof destination === "string" && /^(today|blank|inbox|memory|schedule|chats|[a-f0-9-]{36})$/.test(destination);
}

function deliver() {
  if (!origin || !pending || !ready || ready !== main() || ui.view !== "assistant") return;
  ready.postMessage({ type: "sam-navigate", action: pending }, origin);
  pending = undefined;
}

export function openSam(action: string) {
  pending = action;
  if (ui.view !== "assistant") navigate("assistant");
  deliver();
}

async function registerDigest(viewer: string, digest: string, port: MessagePort) {
  try {
    const response = await fetch("/api/assistant/access", {
      method: "POST", mode: "same-origin", redirect: "error", signal: AbortSignal.timeout(6000),
      headers: { "Content-Type": "text/plain", "X-Sam-Viewer-Origin": viewer }, body: digest
    });
    port.postMessage(response.status === 204);
  } catch {
    port.postMessage(false);
  } finally {
    port.close();
  }
}

function receive(event: MessageEvent) {
  if (!origin || event.origin !== origin || !event.source) return;
  const data = event.data;
  if (data?.type === "sam-access") {
    const port = event.ports[0];
    if (event.source !== recent?.contentWindow && (ui.view !== "assistant" || event.source !== main())) return;
    if (port && typeof data.digest === "string" && /^[a-f0-9]{64}$/.test(data.digest)) {
      void registerDigest(origin, data.digest, port);
    }
    return;
  }
  if (event.source === recent?.contentWindow) {
    if (data?.type === "sam-size" && Number.isInteger(data.height) && Number.isSafeInteger(data.count)) {
      recent.style.height = Math.min(480, Math.max(0, data.height)) + "px";
      count = data.count;
      update();
    }
    if (data?.type === "sam-open" && typeof data.action === "string" && /^(new|chats|(?:review-delete:)?[a-f0-9-]{36})$/.test(data.action)) openSam(data.action);
  } else if (ui.view === "assistant" && event.source === main()) {
    if (data?.type === "sam-ready") {
      ready = event.source as Window;
      const saved = window.history.state?.samPage;
      if (!pending && restorable(saved)) pending = saved;
      layout();
      deliver();
    }
    if (data?.type === "sam-away") { ready = null; selected = ""; update(); }
    if (data?.type === "sam-selected" && typeof data.selected === "string") {
      selected = data.selected;
      if (restorable(selected) && window.history.state?.samPage !== selected) {
        window.history.replaceState({ ...window.history.state, samPage: selected }, "");
      }
      update();
    }
  }
}

// Keep the private list mounted while task updates replace the project tree.
export function syncSamRail(rail: HTMLElement) {
  const next = ui.assistantEnabled && !simulationActive() ? viewerOrigin(ui.viewerOrigin) : null;
  if (next !== origin || recent && !rail.contains(recent)) {
    appearance?.disconnect();
    dimensions?.disconnect();
    recent?.remove();
    window.removeEventListener("message", receive);
    recent = undefined;
    origin = next;
    count = 0;
    selected = "";
    pending = undefined;
    ready = null;
    if (origin) {
      recent = document.createElement("iframe");
      recent.className = "sam-rail";
      recent.title = "Assistant chats";
      recent.referrerPolicy = "no-referrer";
      recent.sandbox.add("allow-scripts", "allow-same-origin");
      recent.src = viewerUrl(origin) + "#recent";
      window.addEventListener("message", receive);
      rail.firstElementChild?.after(recent);
      appearance = new MutationObserver(() => { layout(); update(); });
      appearance.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
      dimensions = new ResizeObserver(layout);
      dimensions.observe(recent);
    }
  }
  if (ui.view !== "assistant") {
    ready = null;
    selected = "";
    pending = undefined;
  }
  update();
}
