/** Static pages for Skills, policies and the version check. All text is made up for the demo. */

export const DEMO_SKILLS: Array<{ name: string; description: string; category: "loop" | "platform" | "engineering" | "domain" | "other"; content: string }> = [
  { name: "code-review", description: "Review a change for bugs, risk and missing tests.", category: "engineering", content: "# Code review\n\nRead the diff first, then the code around it.\n\n1. Does it do what the ticket asks?\n2. What can break for users?\n3. Is the new logic tested?\n\nReport findings in order of risk." },
  { name: "pr-driven-execution", description: "Work in small commits and open a pull request when checks pass.", category: "loop", content: "# PR-driven execution\n\nMake the smallest change that meets the plan. Run the checks before every push. Open the pull request with a short summary and what was tested." },
  { name: "technical-investigation", description: "Find the cause of a problem before changing code.", category: "engineering", content: "# Technical investigation\n\nReproduce the problem. Write down what you saw. Narrow it to one cause. Only then propose a fix." },
  { name: "product-discovery", description: "Turn a short request into a clear, scoped plan.", category: "domain", content: "# Product discovery\n\nAsk what the person wants to change and why. Keep questions few. End with a plan they can approve." },
  { name: "content-production", description: "Draft and edit documents with a clear structure.", category: "domain", content: "# Content production\n\nStart from the reader. One idea per section. Cut anything that does not help them act." },
  { name: "operator-handoff", description: "Hand finished work back with a short summary.", category: "loop", content: "# Operator handoff\n\nSay what changed, where to look, and what was checked. Keep it under ten lines." }
];

export const DEMO_KERNEL: Record<string, string> = {
  "autonomy-policy": "# Autonomy Policy\n\nTickets move from queued to approved before any agent runs. Approved tickets may run end to end inside their scope.",
  "memory-policy": "# Memory Policy\n\nEach project keeps its own notes. Agents read them at the start of a turn and may propose additions.",
  "operating-principles": "# Operating Principles\n\nThe repository is the system of record. Generated state can always be rebuilt from it.",
  "workflow-policy": "# Workflow Policy\n\nEvery approved ticket runs as one or more turns under this contract."
};

export const DEMO_VERSION = {
  installed: "0.16.0",
  latest: "0.16.0",
  behind: false,
  fetchedAt: null,
  canSelfUpdate: false,
  lastUpdate: null
};
