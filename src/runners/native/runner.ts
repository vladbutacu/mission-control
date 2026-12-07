import { ChatGptPlan, planResource } from "../../core/native-agent/chatgpt.ts";
import type { AgentRunner, AgentTurnRequest, AgentTurnResult } from "../types.ts";
import { checkedResponse } from "./responses.ts";
import { ticketBranch } from "../ticket-handoff.ts";
import { runNativeContext } from "./turn.ts";

export class NativeAgentRunner implements AgentRunner {
  readonly agent = "mission-control";
  private active?: AbortController;
  private readonly readOnly: boolean;
  private readonly access: (root: string) => Promise<string>;
  private readonly http: typeof fetch;
  constructor(readOnly = false, access = (root: string) => new ChatGptPlan(root).access(), http = fetch) {
    this.readOnly = readOnly;
    this.access = access;
    this.http = http;
  }

  abort() {
    this.active?.abort();
  }

  async runTurn(request: AgentTurnRequest): Promise<AgentTurnResult> {
    const controller = new AbortController();
    this.active = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(180000)]);
    const saved = new Map<string, string>();
    let command = "Mission Control Agent";
    try {
      if (!request.harnessRoot) throw new Error("Mission Control Agent requires a ticket harness.");
      const token = await this.access(request.harnessRoot);
      const headers = { authorization: "Bearer " + token, "content-type": "application/json" };
      const catalog = await this.http(planResource + "/models", { headers, signal, redirect: "error" });
      await checkedResponse(catalog);
      const models = (await catalog.json()).models as { visibility: string; slug: string }[];
      const model = models?.find((entry) => entry.visibility === "list" && entry.slug)?.slug;
      if (!model)
        throw new Error(
          "No model is available for this ChatGPT plan. Reconnect or select another configured agent."
        );
      command += " (" + model + ")";
      const execute = !this.readOnly && (request.mode ?? "execute") === "execute";
      const branch = execute ? await ticketBranch(request) : undefined;
      const reply = await runNativeContext(
        {
          ...(branch ? { branch } : {}),
          request,
          http: this.http,
          model,
          token,
          signal,
          saved,
          remaining: 18,
          children: 0
        },
        Boolean(branch)
      );
      return { reply, command, exitCode: 0, rawLog: reply };
    } catch (error) {
      const reason = controller.signal.aborted
        ? "Stopped by operator."
        : error instanceof Error
          ? error.message
          : "Native agent failed.";
      const report = saved.size
        ? reason + "\nFiles saved before the turn stopped: " + [...saved.keys()].join(", ")
        : reason;
      return { reply: "", exitCode: 1, command, blockedReason: report, rawLog: report };
    } finally {
      delete this.active;
    }
  }
}
