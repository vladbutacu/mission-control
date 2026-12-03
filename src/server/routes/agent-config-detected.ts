import path from "node:path";

import type { Router } from "express";

import { loadAgentConfig } from "../../core/agents/config/store.ts";
import type { UsageProviderDeps } from "../../core/agents/config/usage-providers.ts";
import { createDetector, defaultDetectDeps } from "../../core/agents/detect/index.ts";
import { getProject } from "../../core/projects/registry.ts";
import { asyncRoute, type ServerOptions } from "./helpers.ts";

/** GET /agent-config/detected: read-only view of each tool's real provider and models. */
export function mountDetectedRoute(router: Router, options: ServerOptions, usageDeps: UsageProviderDeps): void {
  const detector = createDetector(
    // In tests, never spawn tools or read the operator's home.
    options.testMode
      ? {
          ...defaultDetectDeps(options.root, async () => null),
          home: path.join(options.root, "state", "detect-home"),
          env: {},
          resolveCommand: () => null,
          findBrokenLink: async () => undefined
        }
      : defaultDetectDeps(options.root, (command) => usageDeps.fetchCodexModels(command, options.root))
  );

  // Read-only view of each tool's real provider and models. Nothing is stored.
  router.get(
    "/agent-config/detected",
    asyncRoute(async (req, res) => {
      const { tools, pools } = await loadAgentConfig(options.root);
      const only = typeof req.query["tool"] === "string" ? req.query["tool"] : undefined;
      const selected = only ? tools.filter((tool) => tool.id === only) : tools;
      if (only && selected.length === 0) {
        res.status(404).json({ error: `Unknown tool "${only}".` });
        return;
      }
      const projectId = typeof req.query["project"] === "string" ? req.query["project"] : undefined;
      // A registered project id, never a path from the client.
      const project = projectId ? await getProject(options.root, projectId) : undefined;
      if (projectId && !project) {
        res.status(404).json({ error: `Unknown project "${projectId}".` });
        return;
      }
      res.json(
        await detector.detect(selected, pools, {
          refresh: req.query["refresh"] === "1",
          ...(project ? { projectDir: project.repoPath } : {})
        })
      );
    })
  );
}
