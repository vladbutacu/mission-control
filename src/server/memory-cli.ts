import { previewUpgrade, switchProjectMemory } from "../memory/project-cutover.ts";

const usage = "Usage: mission-control memory upgrade [--confirm <reviewed digest> | --cancel]";
const active = "Project notes are active.";

function count(n: number, noun: string) {
  return n + " " + noun + (n === 1 ? "" : "s");
}

export async function runMemoryCommand(args: readonly string[], root: string): Promise<string> {
  const [action, option, approval] = args;
  if (action !== "upgrade") throw Error(usage);
  if (args.length === 1) {
    const preview = await previewUpgrade(root);
    if (preview.state === "active") return active;
    const command = "\nmission-control memory upgrade --confirm " + preview.approval;
    if (preview.state === "locked") {
      return "A state operation still holds the installation. If the upgrade stopped, run the approved command again." + command;
    }
    const message = preview.state === "preview"
      ? `Review ${count(preview.projects, "project")} and ${count(preview.notes, "note")}.\n` +
        "Originals stay in project history. Previous releases will stop working with this installation."
      : "Finish the interrupted upgrade with the original approval.";
    return message + command;
  }
  if (args.length === 2 && option === "--cancel") {
    await switchProjectMemory(root, "cancel");
    return "Preparation cancelled. The original notes remain in use.";
  }
  if (args.length === 3 && option === "--confirm" && approval && /^[a-f0-9]{64}$/.test(approval)) {
    await switchProjectMemory(root, approval);
    return active;
  }
  throw Error(usage);
}
