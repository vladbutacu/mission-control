import { inject } from "vitest";

process.env["HARNESS_AGENTKIT_ROOT"] = inject("agentKitRoot");

// Git hooks export GIT_* variables; inherited env breaks temp-repo git commands in tests.
for (const key of ["GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE", "GIT_PREFIX"] as const) {
  delete process.env[key];
}

// Keep routing detection away from the operator's real ~/.claude settings.
process.env["HARNESS_DETECT_HOME"] = "/nonexistent/harness-detect-home";
