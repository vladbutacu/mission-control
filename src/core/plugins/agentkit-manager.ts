import { getProject } from "../projects/registry.ts";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, realpath, rename, rm } from "node:fs/promises";
import path from "node:path";
import { agentKitInstallationAt, readAgentKitSkillAt } from "../catalog/agentkit.ts";
import { agentKitBinding } from "../catalog/default-skills.ts";
import { readSkill } from "../catalog/skills-catalog.ts";
import { listAllRuns } from "../tasks/runs.ts";
import { readWorkflowFiles } from "../workflows/cache.ts";
import { referencedSkillIds } from "../workflows/skill-validation.ts";
import { isNewerAgentKitVersion } from "./version.ts";
import {
  type AgentKitSelection,
  agentKitSelection,
  agentKitSharedRoot,
  managedAgentKitRoot,
  selectAgentKit,
  withAgentKitActivation
} from "./agentkit-state.ts";
import {
  latestArchive,
  publishedArchive,
  stageArchive,
  stableVersion,
  type ArchiveRelease
} from "./agentkit-release.ts";

const official = { latest: latestArchive, published: publishedArchive, stage: stageArchive };
export class PluginConflict extends Error {}
export class PluginInputError extends Error {}

type Action = "install" | "update" | "connect" | "disconnect" | "uninstall" | "cleanup";
type Change = { action: Action; fingerprint: string; version?: string; digest?: string };

async function dependencies(root: string) {
  const resolved = new Map<string, { binding: string; available: boolean } | null>();
  const affectedWorkflows = [];
  const unavailableWorkflows = [];
  const inUse = new Set<string>();
  for (const workflow of (await readWorkflowFiles(root)).values()) {
    let affected = false,
      missing = false;
    for (const id of referencedSkillIds(workflow)) {
      const binding = agentKitBinding(id);
      if (!binding) continue;
      if (!resolved.has(id)) {
        const skill = await readSkill(root, id).catch(() => null);
        resolved.set(id, skill?.source === "harness" ? null : { binding, available: !!skill });
      }
      const dependency = resolved.get(id);
      if (!dependency) continue;
      if (dependency.available) {
        affected = true;
        inUse.add(dependency.binding);
      } else missing = true;
    }
    const summary = { id: workflow.id, name: workflow.name };
    if (affected) affectedWorkflows.push(summary);
    if (missing) unavailableWorkflows.push(summary);
  }
  return {
    affectedWorkflows: affectedWorkflows.sort((a, b) => a.id.localeCompare(b.id)),
    unavailableWorkflows: unavailableWorkflows.sort((a, b) => a.id.localeCompare(b.id)),
    inUse: [...inUse].sort()
  };
}

async function managedDirectory(root: string) {
  let directory = await realpath(root);
  for (const component of ["data", "plugins", "agentkit"]) {
    directory = path.join(directory, component);
    await mkdir(directory, { mode: 0o700 }).catch((err) => {
      if (err.code !== "EEXIST") throw err;
    });
    if (!(await lstat(directory)).isDirectory()) throw new Error("The managed plugin directory is unavailable.");
  }
  return directory;
}

export class AgentKitManager {
  private readonly root: string;
  private readonly source: typeof official;
  constructor(root: string, source = official) {
    this.root = root;
    this.source = source;
  }

  async status() {
    const selection = await agentKitSelection(this.root);
    const shared = await agentKitInstallationAt(agentKitSharedRoot());
    const installed =
      selection.mode === "managed"
        ? await agentKitInstallationAt(managedAgentKitRoot(this.root, selection.digest))
        : selection.mode === "shared"
          ? shared
          : null;
    const { affectedWorkflows, unavailableWorkflows, inUse } = await dependencies(this.root);
    const fingerprint = createHash("sha256")
      .update(
        JSON.stringify([
          selection,
          agentKitSharedRoot(),
          shared?.version,
          installed?.version,
          affectedWorkflows,
          unavailableWorkflows,
          inUse
        ])
      )
      .digest("hex");
    return {
      mode: selection.mode,
      cleanupPending: Boolean(selection.pendingRemoval),
      installedVersion: installed?.version ?? null,
      sharedVersion: shared?.version ?? null,
      affectedWorkflows,
      unavailableWorkflows,
      fingerprint
    };
  }

  async check() {
    const release = await this.source.latest();
    return { ...(await this.status()), release: { version: release.version, digest: release.digest } };
  }

  async apply(change: Change) {
    if (
      !change ||
      !["install", "update", "connect", "disconnect", "uninstall", "cleanup"].includes(change.action) ||
      typeof change.fingerprint !== "string"
    )
      throw new PluginInputError("Choose a plugin action from Settings.");
    const initial = await this.status();
    if (initial.fingerprint !== change.fingerprint)
      throw new PluginConflict("The plugin or affected workflows changed. Review them again.");
    if (initial.cleanupPending !== (change.action === "cleanup"))
      throw new PluginConflict("Refresh plugin settings and finish pending cleanup first.");
    const download = change.action === "install" || change.action === "update";
    if (
      (change.action === "install" && initial.installedVersion) ||
      (change.action === "update" && !initial.installedVersion) ||
      (change.action === "disconnect" && (initial.mode !== "shared" || !initial.installedVersion)) ||
      (change.action === "uninstall" && initial.mode !== "managed") ||
      (change.action === "connect" && (initial.mode !== "disconnected" || !initial.sharedVersion))
    ) {
      throw new PluginConflict("This action is unavailable for the selected installation.");
    }
    let stage: string | undefined;
    let stagedRoot: string | undefined;
    let release: ArchiveRelease | undefined;
    try {
      if (download) {
        if (
          !stableVersion(change.version) ||
          typeof change.digest !== "string" ||
          !/^sha256:[a-f0-9]{64}$/.test(change.digest)
        )
          throw new PluginInputError("Check for a release before installing it.");
        if (initial.installedVersion && !isNewerAgentKitVersion(change.version, initial.installedVersion))
          throw new PluginConflict("Select a newer AgentKit release.");
        release = await this.source.published(change.version);
        if (release.version !== change.version || release.digest !== change.digest)
          throw new PluginConflict("The published release changed. Check again.");
        stage = await mkdtemp(path.join(await managedDirectory(this.root), ".stage-"));
        stagedRoot = await this.source.stage(release, stage);
        const staged = await agentKitInstallationAt(stagedRoot);
        if (!staged || staged.version !== release.version)
          throw new Error("The release does not provide a compatible skills plugin.");
        if (initial.installedVersion) {
          for (const binding of (await dependencies(this.root)).inUse) {
            if (!(await readAgentKitSkillAt(staged, binding).catch(() => null)))
              throw new PluginConflict(
                "The selected release is missing a workflow skill currently in use: " + binding
              );
          }
        }
      }
      return await withAgentKitActivation(this.root, async () => {
        if ((await this.status()).fingerprint !== change.fingerprint)
          throw new PluginConflict("The plugin or affected workflows changed. Review them again.");
        const active = (await listAllRuns(this.root)).find(run => run.status === "running");
        if (active) {
          const project = active.projectId ? await getProject(this.root, active.projectId) : undefined;
          const scope = project?.name ?? active.projectId ?? "Mission Control";
          throw new PluginConflict(`A run is active. Wait for “${active.taskTitle}” in ${scope} to finish.`);
        }
        const previous = await agentKitSelection(this.root);
        let next: AgentKitSelection = previous;
        if (change.action !== "cleanup") {
          if (stagedRoot && release) {
            const digest = release.digest.slice(7);
            const target = managedAgentKitRoot(this.root, digest);
            if (previous.mode === "managed" && previous.digest === digest)
              throw new PluginConflict("This managed release is already selected.");
            await rm(target, { recursive: true, force: true });
            await rename(stagedRoot, target);
            next = { mode: "managed", digest };
          } else next = { mode: change.action === "connect" ? "shared" : "disconnected" };
          if (previous.mode === "managed") next = { ...next, pendingRemoval: previous.digest };
          await selectAgentKit(this.root, next);
        }
        if (next.pendingRemoval) {
          await managedDirectory(this.root);
          await rm(managedAgentKitRoot(this.root, next.pendingRemoval), { recursive: true, force: true });
          const { pendingRemoval: _removed, ...clean } = next;
          await selectAgentKit(this.root, clean);
        }
        return this.status();
      });
    } finally {
      if (stage) await rm(stage, { recursive: true, force: true });
    }
  }
}
