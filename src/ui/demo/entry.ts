import "./demo.css";
import { createDemoBackend } from "./backend/backend.js";
import { mountDemoBar } from "./bar.js";
import { installDemoBackend } from "./install.js";

// Demo entry: fake the server first, then start the real app unchanged.
const backend = createDemoBackend();
installDemoBackend(backend);
document.documentElement.classList.add("is-demo");
try {
  // The first-run checklist asks to install an agent CLI, which means nothing here.
  localStorage.setItem("harness:setup-dismissed", "1");
} catch {
  /* storage blocked: the checklist shows, which is harmless */
}
mountDemoBar(backend);
await import("../main.ts");
