import * as runtimeInstalled from "../../src/core/agents/runtime/installed.ts";

/** Treat each enabled test tool as installed so routing fixtures do not depend on host CLIs. */
export function stubEnabledAgentToolsAsInstalled(): void {
  vi.spyOn(runtimeInstalled, "resolveInstalledToolIds").mockImplementation((tools) =>
    new Set(tools.filter((tool) => tool.enabled).map((tool) => tool.id))
  );
}
