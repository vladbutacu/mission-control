import { execFileSync } from "node:child_process";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import process from "node:process";

const [role, logFile] = process.argv.slice(2);
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const payload = "Missing payload returns a stable error.";
let prompt = "";
for await (const chunk of process.stdin) prompt += chunk;

let result;
if (prompt.includes("Respond with strict JSON only: {\"title\"")) {
  result = { title: "fix: handle missing payload", description: payload };
  await appendFile(logFile, "compose\n");
} else if (role === "author") {
  const branch = git("branch", "--show-current");
  const fixed = await readFile("payload.txt", "utf8").catch(() => "");
  if (fixed.trim() !== payload) {
    await writeFile("payload.txt", payload + "\n");
    git("add", "payload.txt");
    git("commit", "-m", "Handle missing payload");
    git("push", "origin", `HEAD:refs/heads/${branch}`);
    await appendFile(logFile, "push " + git("rev-parse", "HEAD") + "\n");
  } else {
    await appendFile(logFile, "verify " + git("rev-parse", "HEAD") + "\n");
  }
  result = { outcome: "artifact", content: payload };
} else if (prompt.includes('Return a JSON object with outcome "plan"')) {
  await appendFile(logFile, "plan\n");
  result = {
    outcome: "plan", content: "Return a stable error for a missing payload.",
    references: ["verify.mjs"], scope: "unchanged", openDecision: null,
    reviewRecommendation: { mode: "final_only", reason: "The behavior is bounded by the regression check.",
      openDecision: null, uncertainty: null }
  };
} else {
  await appendFile(logFile, "review " + git("rev-parse", "HEAD") + "\n");
  result = { decision: "approve", summary: "The checked revision handles missing payloads.", comments: [] };
}
process.stdout.write(JSON.stringify({
  type: "item.completed", item: { type: "agent_message", text: JSON.stringify(result) }
}) + "\n");
