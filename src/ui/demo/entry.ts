import "./demo.css";
import { createDemoBackend } from "./backend/backend.js";
import { mountDemoBar } from "./bar.js";
import { installDemoBackend } from "./install.js";

document.documentElement.classList.add("is-demo");
if (new URLSearchParams(location.search).has("sam")) {
  const { mountSamDemo } = await import("./sam.js");
  mountSamDemo();
} else {
  const backend = createDemoBackend();
  installDemoBackend(backend);
  try {
    // The first-run checklist asks to install an agent CLI, which means nothing here.
    localStorage.setItem("harness:setup-dismissed", "1");
  } catch {
    /* storage blocked: the checklist shows, which is harmless */
  }
  mountDemoBar(backend);
  await import("../main.ts");
}
