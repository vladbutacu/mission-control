import { openSam } from "@ui/shell/sam-rail.js";
import { navigate } from "@ui/app/router.js";
import { ui } from "./state.js";

export function applyMenuLaunch() {
  if (ui.view !== "assistant") return;
  const capture = window.location.hash === "#/assistant?capture=1";
  const menu = window.location.hash === "#/assistant?menu=1";
  if (!menu && !capture) return;
  if (!ui.assistantEnabled || !ui.viewerOrigin) {
    navigate("settings", null, { settingsSection: "assistant" });
  } else {
    window.history.replaceState(window.history.state, "", "#/assistant");
    if (capture) openSam("capture");
  }
}
