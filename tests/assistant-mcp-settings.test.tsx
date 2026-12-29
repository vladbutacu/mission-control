// @vitest-environment happy-dom
/* global document */
import { act } from "preact/test-utils";
import { h, render } from "preact";
import { afterEach, expect, it, vi } from "vitest";
import { McpSettings } from "../src/ui/features/settings/assistant-mcp-settings.tsx";

const host = document.createElement("div");
document.body.append(host);
afterEach(() => { act(() => render(null, host)); });
function button(label: string) {
  const found = [...host.querySelectorAll("button")].find(el => el.textContent?.trim() === label);
  if (!found) throw Error("Missing " + label);
  return found;
}
it("requires a supported read and an explicit review before enabling a source", async () => {
  const call = vi.fn(async (action: string) => {
    if (action === "discover") return { identity: "Server", tools: [
      { name: "read", supported: true }, { name: "delete", supported: false },
    ] };
    if (action === "probe") return { review: "r1", identity: "Server", tool: "read", sample: [], partial: false };
    if (action === "enable") return {};
    return [];
  });
  await act(async () => render(h(McpSettings, { call }), host));
  await act(async () => button("Add MCP source").click());
  const fields = host.querySelectorAll("input");
  for (const [index, value] of ["https://example.test/mcp", "", "account", "resource"].entries()) {
    fields[index]!.value = value;
    fields[index]!.dispatchEvent(new Event("input", { bubbles: true }));
  }
  await act(async () => button("Discover tools").click());
  expect(host.querySelector('option[value="delete"]')).toBeNull();
  const select = host.querySelector("select")!;
  select.value = "read";
  await act(async () => select.dispatchEvent(new Event("change", { bubbles: true })));
  expect(call.mock.calls.some(([action]) => action === "enable")).toBe(false);
  await act(async () => button("Test read").click());
  expect(host.textContent).toContain("Server");
  expect(call.mock.calls.some(([action]) => action === "enable")).toBe(false);
  await act(async () => button("Enable read access").click());
  expect(call).toHaveBeenCalledWith("enable", { review: "r1" });
});
