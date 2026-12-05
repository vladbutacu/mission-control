import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { agentKitPluginRoot } from "../plugins/agentkit-state.ts";
import path from "node:path";
import { containedPath } from "../paths/contained.ts";

const domain = /^[a-z][a-z0-9-]*$/;
const resource = /^references\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+\.md$/;

export function isAgentKitSkill(name: string): boolean {
  return name.startsWith("agentkit:");
}

async function releaseDirectory(root: string, entry: unknown) {
  if (typeof entry !== "string") return undefined;
  const directory = containedPath(root, entry);
  if (!directory || directory === root) return undefined;
  const canonical = path.join(await realpath(root), path.relative(root, directory));
  if (await realpath(directory).catch(() => null) !== canonical) return undefined;
  return (await stat(directory)).isDirectory() ? directory : undefined;
}

export async function agentKitInstallation(harnessRoot: string) {
  const root = await agentKitPluginRoot(harnessRoot);
  return root ? agentKitInstallationAt(root) : null;
}

export async function agentKitInstallationAt(root: string) {
  const file = containedPath(root, ".codex-plugin/plugin.json");
  if (!file) return null;
  try {
    const manifest = JSON.parse(await readFile(file, "utf8"));
    const version: unknown = manifest.version;
    if (
      manifest.name !== "agentkit" ||
      typeof version !== "string" ||
      !/^[0-9][0-9A-Za-z.+-]{0,80}$/.test(version) ||
      typeof manifest.skills !== "string"
    )
      return null;
    const directory = await releaseDirectory(root, manifest.skills);
    if (!directory) return null;
    return { directory, version };
  } catch {
    return null;
  }
}

export function parseAgentKitId(name: string) {
  const [id, ...tail] = name.slice("agentkit:".length).split("/");
  const reference = tail.join("/");
  if (!isAgentKitSkill(name) || !id || !domain.test(id) || (tail.length > 0 && !resource.test(reference))) {
    throw new Error("Invalid AgentKit skill or reference.");
  }
  return { id, file: reference || "SKILL.md" };
}

type Installation = NonNullable<Awaited<ReturnType<typeof agentKitInstallation>>>;

async function directoryNames(directory: string | undefined) {
  if (!directory) return [];
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isDirectory() && domain.test(entry.name)).map((entry) => entry.name);
}

export async function agentKitNames(installation: Installation) {
  return (await directoryNames(installation.directory)).sort().map(id => "agentkit:" + id);
}

async function selectedInstallation(root: string) {
  const installation = await agentKitInstallation(root);
  if (!installation) throw new Error("Enable AgentKit in Settings to use this skill.");
  return installation;
}

async function skillLocation(installation: Installation, id: string) {
  const directory = containedPath(installation.directory, id);
  const canonical = path.join(await realpath(installation.directory), id);
  if (!directory || await realpath(directory).catch(() => null) !== canonical) {
    throw new Error(`AgentKit skill is unavailable: ${id}.`);
  }
  return { directory, version: installation.version };
}

export async function readAgentKitSkill(harnessRoot: string, name: string) {
  return readAgentKitSkillAt(await selectedInstallation(harnessRoot), name);
}

export async function readAgentKitSkillAt(installation: Installation, name: string) {
  const { id, file } = parseAgentKitId(name);
  const { directory, version } = await skillLocation(installation, id);
  const target = containedPath(directory, file);
  if (!target || (await realpath(target)) !== path.join(await realpath(directory), file)) {
    throw new Error("Invalid AgentKit skill resource.");
  }
  const content = await readFile(target, "utf8");
  return { name, content, source: "agentkit" as const, sourceId: name, version };
}

export async function agentKitReferences(harnessRoot: string, name: string) {
  const { id } = parseAgentKitId(name);
  const { directory } = await skillLocation(await selectedInstallation(harnessRoot), id);
  const base = await realpath(directory);
  const files: { file: string; content: string }[] = [];
  async function visit(relative: string): Promise<void> {
    const target = containedPath(directory, relative);
    if (!target || await realpath(target).catch(() => null) !== path.join(base, relative)) return;
    const entries = await readdir(target, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const file = relative + "/" + entry.name;
      if (entry.isDirectory()) await visit(file);
      if (entry.isFile() && resource.test(file))
        files.push({ file, content: await readFile(path.join(target, entry.name), "utf8") });
    }
  }
  await visit("references");
  return files;
}
