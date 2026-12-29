// @vitest-environment happy-dom
/* global window */
import { expect, it, vi } from "vitest";
import { ui } from "../src/ui/app/state.ts";
import { navigate } from "../src/ui/app/router.ts";
import { openSam } from "../src/ui/shell/sam-rail.ts";
import { applyMenuLaunch } from "../src/ui/app/menu-launch.ts";

vi.mock("@ui/app/router.js", () => ({ navigate: vi.fn() }));
vi.mock("@ui/shell/sam-rail.js", () => ({ openSam: vi.fn() }));

it("focuses the composer without selecting a new chat for explicit capture and consumes the launch once", () => {
  ui.assistantEnabled = true;
  ui.viewerOrigin = "http://[::1]:41234";
  ui.view = "assistant";
  window.history.replaceState({}, "", "/#/assistant?capture=1");
  applyMenuLaunch();
  applyMenuLaunch();
  expect(openSam).toHaveBeenCalledExactlyOnceWith("capture");
  expect(window.location.hash).toBe("#/assistant");
});

it("opens setup for an unconfigured Sam launch", () => {
  ui.assistantEnabled = false;
  ui.view = "assistant";
  window.history.replaceState({}, "", "/#/assistant?menu=1");
  applyMenuLaunch();
  expect(navigate).toHaveBeenCalledWith("settings", null, { settingsSection: "assistant" });
});


it("opens setup when only sample data is available", () => {
  vi.clearAllMocks();
  ui.assistantEnabled = true;
  ui.viewerOrigin = null;
  ui.view = "assistant";
  window.history.replaceState({}, "", "/#/assistant?menu=1");
  applyMenuLaunch();
  expect(navigate).toHaveBeenCalledWith("settings", null, { settingsSection: "assistant" });
});
