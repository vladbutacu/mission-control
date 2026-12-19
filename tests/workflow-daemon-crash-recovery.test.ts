import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connectWithToken } from "../src/connectors/connections.ts";
import { FileConnectorVault } from "../src/connectors/vault/file.ts";
import { loadAgentConfig, saveAgentConfig } from "../src/core/agents/config/store.ts";
import type { AgentToolConfig, ModelPoolConfig } from "../src/core/agents/config/types.ts";
import { writeQualityGate } from "../src/core/projects/quality-gate.ts";
import { onboardProject } from "../src/core/projects/registry.ts";
import { listAllRuns } from "../src/core/tasks/runs.ts";
import { createTask, getTask } from "../src/core/tasks/tasks.ts";
import { workflowFilePath } from "../src/core/workflows/index.ts";
import { rmRoot } from "./helpers/rm-root.ts";
import { createWorkflowDaemonRoot, execFileAsync, persistPublishBeforeReview } from "./helpers/workflow-daemon-helpers.ts";

type CrashBoundary = "plan" | "approval" | "push" | "pr" | "handoff" | "ready";
type Pull = {
  number: number;
  html_url: string;
  node_id: string;
  head: { ref: string; sha: string };
  base: { ref: string };
  draft: boolean;
  state: "open";
};

function shellQuote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await execFileAsync("git", args, { cwd, timeout: 5000 })).stdout.trim();
}

async function configureProviders(root: string, logFile: string): Promise<void> {
  const bundle = await loadAgentConfig(root);
  const template = bundle.tools.find(({ id }) => id === "codex")!;
  const { profile: _profile, identity: _identity, ...pool } = bundle.pools.find(({ toolId }) => toolId === "codex")!;
  const roles = ["author", "reviewer"] as const;
  const script = fileURLToPath(new URL("./helpers/workflow-daemon-provider.mjs", import.meta.url));
  const command = path.join(root, "fixture-provider");
  await writeFile(command, [
    "#!/bin/sh",
    'while [ "$1" = "-c" ]; do shift 2; done',
    `exec ${shellQuote(process.execPath)} "$@"`
  ].join("\n") + "\n", { mode: 0o700 });
  const tools: AgentToolConfig[] = roles.map((role) => ({
    ...template, id: "local-" + role, displayName: "Local " + role, builtin: false,
    command, adapter: "generic", commandTemplate: [script, role, logFile],
    readOnlyCommandTemplate: [script, role, logFile],
    cli: { ...template.cli, midTurnInput: false }, fallbackCommands: []
  }));
  const pools: ModelPoolConfig[] = roles.map((role) => ({
    ...pool, id: "local-" + role + "-pool", toolId: "local-" + role, builtin: false,
    modelArgs: [], usageSource: "none"
  }));
  const saved = await saveAgentConfig(root, {
    ...bundle, tools: [...bundle.tools.map((tool) => ({ ...tool, enabled: false })), ...tools],
    pools: [...bundle.pools, ...pools]
  });
  for (const { id } of pools) {
    expect(saved.pools.find((candidate) => candidate.id === id)).toMatchObject({
      identity: { provider: "local" }, intelligence: "advanced"
    });
  }
  const bugfix = workflowFilePath(root, "bugfix");
  await writeFile(bugfix, (await readFile(bugfix, "utf8"))
    .replaceAll("claude", "local-author").replaceAll("codex", "local-reviewer")
    .replace("author: auto", "author: local-author")
    .replace("reviewer: auto", "reviewer: local-reviewer"));
}

async function startForge(remote: string): Promise<{
  server: Server;
  url: string;
  pulls: Pull[];
  attempts: { create: number; ready: number };
}> {
  const pulls: Pull[] = [];
  const attempts = { create: 0, ready: 0 };
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url!, "http://127.0.0.1");
      const send = (body: unknown, status = 200) =>
        response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
      const resource = "/repos/fixture/recovery/pulls";
      if (url.pathname === resource && request.method === "GET") {
        return send(pulls.filter((pull) => "fixture:" + pull.head.ref === url.searchParams.get("head")));
      }
      if (url.pathname === resource && request.method === "POST") {
        attempts.create += 1;
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const { base, head, draft } = JSON.parse(Buffer.concat(chunks).toString()) as {
          base: string; head: string; draft: boolean;
        };
        const sha = await git(remote, "rev-parse", "--verify", "refs/heads/" + head);
        if (pulls.some((pull) => pull.head.ref === head)) return send({}, 422);
        const number = pulls.length + 1;
        const pull: Pull = {
          number, html_url: `https://github.com/fixture/recovery/pull/${number}`,
          node_id: "PR_" + number, head: { ref: head, sha }, base: { ref: base }, state: "open", draft
        };
        pulls.push(pull);
        return send(pull, 201);
      }
      const pullNumber = Number(url.pathname.match(/^\/repos\/fixture\/recovery\/pulls\/(\d+)/)?.[1]);
      const pull = pulls.find(({ number }) => number === pullNumber);
      if (pull && url.pathname === `${resource}/${pull.number}`) return send(pull);
      if (pull && url.pathname === `${resource}/${pull.number}/reviews`) return send([]);
      if (url.pathname === "/graphql" && request.method === "POST") {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const { query, variables } = JSON.parse(Buffer.concat(chunks).toString()) as {
          query: string; variables: { pullRequestId: string };
        };
        const planned = pulls.find(({ node_id }) => node_id === variables.pullRequestId);
        if (planned && query.includes("markPullRequestReadyForReview")) {
          attempts.ready += 1;
          planned.draft = false;
          return send({ data: { markPullRequestReadyForReview: { pullRequest: { id: planned.node_id } } } });
        }
      }
      return send({ path: url.pathname }, 404);
    })().catch((error: unknown) => response.writeHead(500).end(String(error)));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing local forge address");
  return { server, url: `http://127.0.0.1:${address.port}`, pulls, attempts };
}

describe.skipIf(process.platform === "win32")("daemon crash recovery through forge handoff", () => {
  it("recovers plan, approval, push and PR creation without publishing a duplicate", async () => {
    const root = await createWorkflowDaemonRoot();
    const repo = path.join(root, "repo");
    const remote = path.join(root, "origin.git");
    const logFile = path.join(root, "provider.log");
    let forge: Awaited<ReturnType<typeof startForge>> | undefined;
    let child: ChildProcess | undefined;
    let output = "";

    function start(boundary?: CrashBoundary, taskId?: string) {
      child = fork(fileURLToPath(new URL("./helpers/workflow-daemon-crash.mjs", import.meta.url)), {
        execArgv: ["--import", "tsx"], silent: true, env: {
          ...process.env, HARNESS_ROOT: root, HARNESS_VAULT: "file", LOCAL_FORGE: forge!.url,
          CRASH_AT: boundary, CRASH_TASK: taskId
        }
      });
      for (const stream of [child.stdout, child.stderr]) {
        stream?.on("data", (chunk: Buffer) => { output += chunk.toString(); });
      }
      const exit = once(child, "close");
      const listening = Promise.race([
        once(child, "message").then(([message]) => (message as { port: number }).port),
        exit.then(() => { throw new Error("Daemon exited unexpectedly:\n" + output); })
      ]);
      void listening.catch(() => {});
      return { listening, exit };
    }

    async function expectCrash(daemon: ReturnType<typeof start>) {
      let timeout: ReturnType<typeof setTimeout>;
      const deadline = new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error("Daemon did not reach the crash boundary:\n" + output)), 18_000);
      });
      try {
        expect(await Promise.race([daemon.exit, deadline]), output).toEqual([null, "SIGKILL"]);
      } finally {
        clearTimeout(timeout!);
      }
      child = undefined;
    }

    try {
      await mkdir(repo);
      await git(root, "init", "--bare", remote);
      await git(repo, "init", "-b", "main");
      await git(repo, "config", "user.name", "Recovery Fixture");
      await git(repo, "config", "user.email", "recovery@example.invalid");
      await git(repo, "config", "core.sshCommand", shellQuote(path.join(root, "git-transport")));
      await git(repo, "config", "ssh.variant", "simple");
      await writeFile(path.join(root, "git-transport"), [
        "#!/bin/sh",
        "case \"$2\" in",
        `  git-upload-pack*) exec git upload-pack ${shellQuote(remote)} ;;`,
        `  git-receive-pack*) exec git receive-pack ${shellQuote(remote)} ;;`,
        "  *) exit 1 ;;",
        "esac"
      ].join("\n") + "\n", { mode: 0o700 });
      await git(repo, "remote", "add", "origin", "ssh://git@github.com/fixture/recovery.git");
      await writeFile(path.join(repo, "verify.mjs"), [
        'import { readFileSync } from "node:fs";',
        'if (readFileSync("payload.txt", "utf8") !== "Missing payload returns a stable error.\\n") process.exit(1);'
      ].join("\n"));
      await git(repo, "add", "verify.mjs");
      await git(repo, "commit", "-m", "Seed fixture");
      await git(repo, "push", "-u", "origin", "main");
      await git(remote, "symbolic-ref", "HEAD", "refs/heads/main");
      const project = await onboardProject(root, { repoPath: repo });
      await writeQualityGate(root, project.id, {
        status: "ready", checks: [{ name: "payload regression", category: "test", command: "node verify.mjs",
          required: true, evidence: ["verify.mjs"] }],
        rationale: "Require the payload regression.", repoPath: repo, generatedAt: new Date().toISOString()
      });
      await configureProviders(root, logFile);
      await connectWithToken(root, "github", "fixture-token", {
        vault: new FileConnectorVault(root),
        fetchImpl: async () => Response.json({ id: 21, login: "fixture" })
      });
      forge = await startForge(remote);

      const bugfix = {
        description: "Handle missing payloads using the existing error contract.", source: "manual" as const,
        workflowId: "bugfix", projectId: project.id, repoPath: repo,
        targets: [{ raw: "@" + repo, path: repo, kind: "directory" as const }]
      };
      const reviewed = await createTask(root, { ...bugfix, title: "Reviewed bugfix", reviewPreference: "plan_and_final" });
      await persistPublishBeforeReview(root, reviewed.id);
      const planDaemon = start("plan", reviewed.id);
      await expectCrash(planDaemon);
      const gated = (await getTask(root, reviewed.id))!;
      expect(gated.workflowRun?.currentStepId).toBe("plan_gate");
      expect(gated.workflowRun?.planArtifacts).toMatchObject([{ version: 1, content: "Return a stable error for a missing payload." }]);
      expect(gated.activeSteeringAttempt?.phase).toBe("settling");
      expect(forge.pulls).toHaveLength(0);

      const approvalDaemon = start("approval", reviewed.id);
      const port = await approvalDaemon.listening;
      const approve = (daemonPort: number) => fetch(`http://127.0.0.1:${daemonPort}/api/tasks/${reviewed.id}/approve-plan`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ version: 1 }),
        signal: AbortSignal.timeout(10_000)
      });
      await expect(approve(port)).rejects.toThrow();
      await expectCrash(approvalDaemon);
      const approved = (await getTask(root, reviewed.id))!;
      expect(approved.workflowRun?.currentStepId).toBe("fix");
      expect(approved.workflowRun?.planDecision).toMatchObject({ version: 1, status: "approved" });
      expect(await readFile(logFile, "utf8")).toBe("plan\n");

      const reviewedDaemon = start();
      expect((await approve(await reviewedDaemon.listening)).status).toBe(409);
      await vi.waitFor(async () => {
        // getTask takes the daemon's locks. Wait for the local forge before reading task state.
        expect(forge?.pulls[0]?.draft, output).toBe(false);
        expect((await getTask(root, reviewed.id))?.forgeReview?.status, output).toBe("ready");
      }, { timeout: 18_000 });
      expect((await getTask(root, reviewed.id))?.workflowRun?.planDecision)
        .toEqual(approved.workflowRun?.planDecision);
      child!.kill("SIGTERM");
      expect(await reviewedDaemon.exit, output).toEqual([0, null]);
      child = undefined;

      const quick = await createTask(root, {
        ...bugfix, title: "Quick bugfix", reviewRecommendation: {
          mode: "final_only", reason: "The behavior is bounded by the regression check.", openDecision: null, uncertainty: null
        }
      });
      await persistPublishBeforeReview(root, quick.id);
      await expectCrash(start("push", quick.id));
      const pushed = (await getTask(root, quick.id))!;
      expect(pushed.workflowRun?.currentStepId).toBe("fix");
      expect(pushed.pushedAt).toBeUndefined();
      expect(pushed.validatedAuthorRevision).toBeUndefined();
      expect(pushed.workflowRun?.planDecision).toBeUndefined();
      const head = await git(remote, "rev-parse", "--verify", "refs/heads/" + pushed.branch);
      const interrupted = (await listAllRuns(root)).find(({ id }) => id === pushed.runId);
      expect(interrupted?.status).toBe("running");
      expect(head).not.toBe(interrupted?.authorBaseline?.revision);
      expect(forge.pulls).toHaveLength(1);

      await expectCrash(start("pr", quick.id));
      const draft = (await getTask(root, quick.id))!;
      expect(draft.workflowRun?.currentStepId).toBe("create_merge_request");
      expect(draft.validatedAuthorRevision).toMatchObject({ revision: head, checks: expect.stringMatching(/^Mechanical checks passed/) });
      expect(draft.mergeRequest).toBeUndefined();
      expect(forge.pulls[1]).toMatchObject({ head: { sha: head, ref: pushed.branch }, base: { ref: "main" }, draft: true });

      await expectCrash(start("handoff", quick.id));
      const terminal = (await getTask(root, quick.id))!;
      expect(terminal.workflowRun?.currentStepId).toBe("handoff");
      expect(terminal.automatedReviewRevision).toMatchObject({ revision: head, decision: "approved" });
      expect(terminal.mergeRequest).toMatchObject({ provider: "github", number: 2 });
      expect(forge.pulls[1]?.draft).toBe(true);

      await expectCrash(start("ready", quick.id));
      expect(forge.pulls[1]?.draft).toBe(false);
      expect((await getTask(root, quick.id))?.forgeReview?.status).not.toBe("ready");

      const finalDaemon = start();
      await finalDaemon.listening;
      await vi.waitFor(async () => {
        const finished = await getTask(root, quick.id);
        expect(finished?.forgeReview, output).toMatchObject({
          status: "ready", draft: false, headRevision: head,
          readiness: { revision: head, validatedRunId: terminal.validatedAuthorRevision?.runId,
            automatedReviewRunId: terminal.automatedReviewRevision?.runId }
        });
        expect(finished?.pendingForgeHandoffRunId).toBeUndefined();
      }, { timeout: 18_000 });
      expect(await git(remote, "rev-parse", "--verify", "refs/heads/" + pushed.branch)).toBe(head);
      expect(forge.attempts).toEqual({ create: 2, ready: 2 });
      const quickRuns = (await listAllRuns(root)).filter(({ taskId }) => taskId === quick.id);
      expect(quickRuns.filter(({ stepId }) => stepId === "fix").map(({ status }) => status).sort())
        .toEqual(["completed", "interrupted"]);
      expect(quickRuns.filter(({ stepId }) => stepId === "review")).toHaveLength(1);
      const providerInvocations = (await readFile(logFile, "utf8")).split("\n");
      expect(providerInvocations.filter((line) => line === "compose")).toHaveLength(3);
      expect(providerInvocations.filter((line) => line === "push " + head)).toHaveLength(1);
      expect(forge.pulls.filter(({ head: ref }) => ref.ref === pushed.branch)).toHaveLength(1);
      child!.kill("SIGTERM");
      expect(await finalDaemon.exit, output).toEqual([0, null]);
      child = undefined;
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) {
        const exit = once(child, "close");
        child.kill("SIGKILL");
        await exit;
      }
      if (forge) await new Promise<void>((resolve) => forge!.server.close(() => resolve()));
      await rmRoot(root);
    }
  }, 90_000);
});
