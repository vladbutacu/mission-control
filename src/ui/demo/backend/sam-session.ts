import type { createSam } from "./sam.js";
import type { viewerSession as realSession } from "../../features/assistant/viewer/session.js";

declare global {
  interface Window { demoSam: ReturnType<typeof createSam> }
}

export function viewerSession(display: Parameters<typeof realSession>[0]) {
  const backend = window.parent.demoSam;
  return {
    ...backend,
    open() {
      if (!backend) return display("locked", "Open Sam from the demo dashboard.");
      const unsubscribe = backend.subscribe(display);
      window.addEventListener("pagehide", unsubscribe, { once: true });
    }
  };
}
