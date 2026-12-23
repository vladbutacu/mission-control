import type { DemoBackend } from "./backend/backend.js";

/** One slim bar above the app: what this is, and a way back to the start. */
export function mountDemoBar(backend: DemoBackend, doc: Document = document): void {
  const bar = doc.createElement("div");
  bar.className = "demo-bar";
  bar.setAttribute("role", "region");
  bar.setAttribute("aria-label", "Demo");

  const label = doc.createElement("span");
  label.className = "demo-bar-label";
  label.textContent = "Demo · made-up data";

  const reset = doc.createElement("button");
  reset.type = "button";
  reset.className = "demo-bar-reset";
  reset.textContent = "Reset";
  reset.addEventListener("click", () => backend.reset());

  const sam = doc.createElement("a");
  sam.className = "demo-bar-reset";
  sam.href = "?sam";
  sam.textContent = "Try Sam";
  bar.append(label, sam, reset);
  doc.body.prepend(bar);
}
