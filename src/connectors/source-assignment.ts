import { readdir, realpath } from "node:fs/promises";
import { readStoredSettings } from "../core/settings.ts";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { withFileLock } from "../core/infra/fs.ts";
import { registerProjectLocked, resolveGitTopLevel, withProjectRegistryLock } from "../core/projects/registry.ts";
import { discoveryCachePath } from "./discovery-coverage.ts";
import { projectBacklogSnapshot } from "./project-backlog.ts";
import { normalizeRepositoryUrl, parseRemoteRepoRef, readOriginRemote } from "./repo-bind.ts";
import { conflictingAccount, fingerprint } from "./source-placement.ts";
import { saveConnection } from "./store.ts";

type Snapshot = Awaited<ReturnType<typeof projectBacklogSnapshot>>;
type Choice = { id: string; projectId?: string; repoPath?: string; name?: string; action: string; revision?: string };

function select(snapshot: Snapshot, id: string) {
  const group = snapshot.groups.find(g => g.id === id);
  const connection = snapshot.connectionSnapshot.connections.find(c => c.id === group?.connectionId);
  if (!group || !connection) throw Error("Source changed. Refresh Unassigned.");
  return { group, connection };
}

function nested(parent: string, child: string) {
  const rel = relative(parent, child);
  return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

type CheckoutScope = { root: string; picked: { path: string; expiresAt: number } | undefined };

async function checkoutPath(scope: CheckoutScope, requested: string) {
  if (scope.picked?.path === requested && scope.picked.expiresAt > Date.now()) return realpath(scope.picked.path);
  const { projectsRoot } = await readStoredSettings(scope.root);
  const hint = "Choose a checkout in the Projects directory or use Browse to select another folder.";
  if (!isAbsolute(requested) || !nested(projectsRoot, requested)) throw Error(hint);
  let current = await realpath(projectsRoot);
  for (const segment of relative(projectsRoot, requested).split(sep).filter(Boolean)) {
    const entries = await readdir(current, { withFileTypes: true });
    const child = entries.find(entry => entry.isDirectory() && entry.name === segment);
    if (!child) throw Error(hint);
    current = join(current, child.name);
    if (await realpath(current) !== current) throw Error(hint);
  }
  return current;
}

async function preview(snapshot: Snapshot, choice: Choice, scope: CheckoutScope) {
  const { group, connection } = select(snapshot, choice.id);
  if (["membership", "permissions"].includes(group.reason)) throw Error("Check list membership and permissions in Connectors.");
  if (Boolean(choice.projectId) === Boolean(choice.repoPath)) throw Error("Choose one project or checkout.");
  const project = snapshot.projects.find(p => p.id === choice.projectId);
  if (choice.projectId && (!project || project.status !== "active")) throw Error("Choose an active project.");
  if (project && conflictingAccount(snapshot.connectionSnapshot.connections, connection, project.id)) {
    throw Error("This project uses a different account. Check project access in Connectors.");
  }
  const repoPath = project?.repoPath ?? await checkoutPath(scope, choice.repoPath?.trim() ?? "");
  if (!isAbsolute(repoPath) || resolveGitTopLevel(repoPath) !== repoPath) {
    throw Error("Choose the root folder of an available Git checkout.");
  }
  if (!project && snapshot.projects.some(p => nested(p.repoPath, repoPath) || nested(repoPath, p.repoPath))) {
    throw Error("This path overlaps a registered project. Choose Link existing or a different checkout.");
  }
  const name = project?.name ?? (choice.name?.trim() || basename(repoPath));
  const remote = await readOriginRemote(repoPath);
  const origin = remote && parseRemoteRepoRef(remote);
  if (connection.providerId !== "clickup") {
    const source = normalizeRepositoryUrl(group.source);
    const target = project?.repositoryUrl ?? (origin ? `https://${origin.host}/${origin.slug}` : undefined);
    if (!source || (remote && !target) || (target && target.toLowerCase() !== source.toLowerCase())) {
      throw Error("This checkout is linked to a different repository. Review its project settings.");
    }
  } else {
    const config = connection.config.clickup;
    if (config?.listId !== group.source && !config?.subscribedListIds?.includes(group.source)) {
      throw Error("List subscription changed. Check Connectors.");
    }
  }
  const effects = snapshot.rows.filter(row => row.placement.id === group.id && !row.taskId && !row.ambiguousLink)
    .map(row => [row.key, row.title, row.labels, row.description, row.updatedAt, row.readiness]);
  const revision = fingerprint([group, connection, project, name, repoPath, remote, effects]);
  return { name, repoPath, count: group.count, signals: group.signals, revision };
}

export async function decideAssignment(root: string, choice: Choice, picked?: CheckoutScope["picked"]) {
  if (!choice || typeof choice.id !== "string" || !["later", "preview", "confirm"].includes(choice.action) ||
    [choice.projectId, choice.name, choice.repoPath].some(value => value !== undefined && typeof value !== "string")) {
    throw Error("Invalid source assignment.");
  }
  const initial = await projectBacklogSnapshot(root);
  if (choice.action === "preview") return preview(initial, choice, { root, picked });
  const { connection: original } = select(initial, choice.id);
  return withFileLock(root, "data/state/issue-pickup", () => withProjectRegistryLock(root, () =>
    withFileLock(root, discoveryCachePath(original.id, "issues"), async () => {
      const current = await projectBacklogSnapshot(root);
      const { connection, group } = select(current, choice.id);
      let projectId = choice.projectId;
      let created = false;
      if (choice.action === "confirm") {
        const target = await preview(current, choice, { root, picked });
        if (target.revision !== choice.revision) throw Error("Assignment changed. Review the current imports and destination.");
        if (!projectId) {
          projectId = (await registerProjectLocked(root, target, target.repoPath, true)).id;
          created = true;
        }
      }
      try {
        await saveConnection(root, (entries, file) => {
          const entry = entries.find(c => c.id === connection.id);
          if (!entry || !isDeepStrictEqual({ ...entry, credentialId: undefined }, { ...connection, credentialId: undefined }) ||
            !isDeepStrictEqual(file.sourceDecisions ?? {}, current.connectionSnapshot.sourceDecisions) ||
            (projectId && conflictingAccount(entries, connection, projectId))) {
            throw Error("Source changed. Refresh Unassigned and review again.");
          }
          const decisions = file.sourceDecisions ??= {};
          if (choice.action === "later") {
            (decisions.deferred ??= {})[group.id] = group.reason;
            return entry;
          }
          if (!projectId) throw Error("Missing destination.");
          if (decisions.deferred) delete decisions.deferred[group.id];
          if (entry.providerId !== "clickup") {
            (decisions.bindings ??= {})[group.id] = { repository: group.source, projectId };
            return entry;
          }
          const clickup = entry.config.clickup!;
          const listProjectBindings = { ...clickup.listProjectBindings, [group.source]: projectId };
          return { ...entry, config: { ...entry.config, clickup: { ...clickup, listProjectBindings } } };
        }, "connector_configured", "success", "operator");
      } catch (error) {
        if (created) return { projectId, retryBinding: true };
        throw error;
      }
      return choice.action === "later" ? { deferred: true } : { projectId };
    })));
}
