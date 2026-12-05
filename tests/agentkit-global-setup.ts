import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestProject } from "vitest/node";
import { writeAgentKitFixture } from "./helpers/agentkit-release.ts";

declare module "vitest" {
  export interface ProvidedContext { agentKitRoot: string }
}

export default async function setup(project: TestProject) {
  const staged = process.env["HARNESS_AGENTKIT_TEST_ROOT"];
  if (staged) {
    project.provide("agentKitRoot", path.resolve(staged));
    return;
  }
  const fixture = await mkdtemp(path.join(tmpdir(), "mc-test-agentkit-"));
  try {
    await writeAgentKitFixture(fixture);
    project.provide("agentKitRoot", fixture);
  } catch (error) {
    await rm(fixture, { recursive: true, force: true });
    throw error;
  }
  return async () => { await rm(fixture, { recursive: true, force: true }); };
}
