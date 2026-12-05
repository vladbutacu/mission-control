import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { rmRoot } from "./helpers/rm-root.ts";
import { nativeCodingTicket } from "./helpers/native-agent-ticket.ts";
import { approveTask, getTask } from "../src/core/tasks/tasks.ts";
import { worktreePathFor } from "../src/core/worktrees/worktrees.ts";
import { runTaskTurn, resumeTask } from "../src/daemon/processor.ts";
import { NativeAgentRunner } from "../src/runners/native/runner.ts";
import { listAllRuns } from "../src/core/tasks/runs.ts";
import { readRunEvents } from "../src/core/runs/events.ts";

it.each(["clean", "operator edit", "ignored file", "unrelated edit", "unrelated tracked edit", "rejected push"])(
  "hands off only verified native edits with a %s fixture",
  async (scenario) => {
    const dir = await mkdtemp(path.join(tmpdir(), "mc-plan-ticket-"));
    try {
      const { root, origin, repo, id } = await nativeCodingTicket(dir);
      const hook = path.join(origin, "hooks", "pre-receive");
      const unrelated = scenario.startsWith("unrelated");
      const git = (...args: string[]) => promisify(execFile)("git", args, { cwd: repo });
      const originalHead = (await git("rev-parse", "HEAD")).stdout.trim();
      const guarded = scenario === "operator edit" || scenario === "ignored file";
      const fileName = scenario === "ignored file" ? "operator.log" : "sum.js";
      const file = path.join(worktreePathFor(root, (await getTask(root, id))!), fileName);
      if (scenario === "ignored file") await writeFile(path.join(repo, ".git/info/exclude"), "operator.log\n");
      if (scenario === "rejected push") await writeFile(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      let rounds = 0;
      const call = (namespace: string, name: string, args: unknown) => [
        { type: "function_call", namespace, name, call_id: name, arguments: JSON.stringify(args) }
      ];
      const http: typeof fetch = async (url, init) => {
        if (String(url).endsWith("/models"))
          return Response.json({ models: [{ slug: "test", visibility: "list" }] });
        const body = JSON.parse(String(init?.body));
        expect(body.input[0].content).toContain("## Required skill: pr-driven-execution");
        const round = rounds++;
        let output;
        if (round === 0) output = call("mission_control", "read_skill", { name: "pr-driven-execution" });
        else if (round === 1) {
          expect(body.input.at(-1).output).toContain("pr-driven-execution");
          if (guarded) await writeFile(file, "// operator edit\n");
          output = call("workspace", "read_file", { path: fileName });
        } else if (round === 2)
          output = call("workspace", "write_file", {
            path: fileName,
            content: "export const sum = (a, b) => a + b;\n"
          });
        else if (round === 3) {
          if (unrelated)
            await writeFile(
              path.join(path.dirname(file), scenario === "unrelated edit" ? "operator.txt" : "sum.test.js"),
              "// operator work\n"
            );
          if (guarded) expect(body.input.at(-1).output).toContain("existing workspace edits");
          expect(
            body.tools
              .flatMap((t: { tools: { name: string }[] }) => t.tools)
              .some((t: { name: string }) => t.name === "submit_ticket_changes")
          ).toBe(true);
          output = call("mission_control", "submit_ticket_changes", {});
        } else {
          expect(body.input.at(-1).output).toContain("Submitted the ticket branch");
          output = [
            {
              type: "message",
              content: [
                {
                  type: "output_text",
                  text: '{"outcome":"artifact","content":"Fixed calculator addition and delivered the tested revision."}'
                }
              ]
            }
          ];
        }
        return new Response(
          "data: " +
            JSON.stringify({
              type: "response.completed",
              response: {
                status: "completed",
                output,
                usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 512 } }
              }
            }) +
            "\n\n"
        );
      };
      const runner = new NativeAgentRunner(false, async () => "granted", http);
      await approveTask(root, id);
      await runTaskTurn(root, id, { runner, wait: true });
      if (guarded) {
        expect(await readFile(file, "utf8")).toBe("// operator edit\n");
        expect((await getTask(root, id))?.validatedAuthorRevision).toBeUndefined();
        return;
      }
      if (unrelated) {
        const blocked = await getTask(root, id);
        expect(blocked?.pendingNativeHandoff).toBeUndefined();
        expect((await git("rev-parse", blocked!.branch!)).stdout.trim()).toBe(originalHead);
        expect(blocked?.blockedReason).toContain("unrelated");
        return;
      }
      if (scenario === "rejected push") {
        const blocked = await getTask(root, id);
        expect(blocked?.pendingNativeHandoff?.revision, blocked?.blockedReason).toBeTruthy();
        await rm(hook);
        rounds = 3;
        await resumeTask(root, id, { runner, wait: true });
        const completed = await getTask(root, id);
        expect(completed?.validatedAuthorRevision?.revision, completed?.blockedReason).toBe(
          blocked?.pendingNativeHandoff?.revision
        );
        expect(completed?.pendingNativeHandoff).toBeUndefined();
      }
      const task = await getTask(root, id);
      const runs = await listAllRuns(root);
      expect(
        task?.validatedAuthorRevision,
        JSON.stringify({ blocked: task?.blockedReason, runs: runs.map((r) => r.blockedReason) })
      ).toBeTruthy();
      expect(task?.workflowRun?.currentStepId).toBe("done");
      const revision = task!.validatedAuthorRevision!;
      expect(
        (await promisify(execFile)("git", ["--git-dir", origin, "show", revision.branch + ":sum.js"])).stdout
      ).toContain("a + b");
      if (scenario === "clean") {
        expect(runs[0]?.preparedSkill).toMatchObject({name:"pr-driven-execution",source:"mission-control",references:[expect.objectContaining({name:"agentkit:engineering/references/verification.md", source:"agentkit"})]});
        expect(runs[0]?.readSkills).toContainEqual(runs[0]!.preparedSkill);
        expect(
          (await readRunEvents(root, runs[0]!.id)).filter((e) => e.usage?.cachedInputTokens === 512)
        ).toHaveLength(5);
      }
    } finally {
      await rmRoot(dir);
    }
  },
  90000
);
