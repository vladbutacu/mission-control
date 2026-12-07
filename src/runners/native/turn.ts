import { createHash } from "node:crypto";
import { readSkillForRun, SkillSizeLimitError } from "../../core/catalog/run-skills.ts";
import { planResource } from "../../core/native-agent/chatgpt.ts";
import type { AgentTurnRequest } from "../types.ts";
import { readCompleted } from "./responses.ts";
import { authorizeWrite, submitTicketChanges } from "../ticket-handoff.ts";
import { workspaceCall, workspaceTools } from "./workspace.ts";

interface Turn {
  request: AgentTurnRequest;
  http: typeof fetch;
  token: string;
  model: string;
  signal: AbortSignal;
  saved: Map<string, string>;
  branch?: string;
  remaining: number;
  children: number;
}

const instructions =
  "You are the Mission Control Agent. Follow the ticket and its selected skill. Read files before editing them. Use a read-only delegate for a focused investigation when needed. Report actual edits and checks.";
const submit = {
  type: "function",
  name: "submit_ticket_changes",
  description:
    "Run the configured project checks and commit your edits. Mission Control handles publication according to the ticket workflow.",
  strict: true,
  parameters: { type: "object", properties: {}, required: [], additionalProperties: false }
};
const inspect = {
  type: "function",
  name: "delegate_readonly",
  description: "Ask a read-only agent one focused question about the current ticket workspace.",
  strict: true,
  parameters: {
    type: "object",
    properties: { question: { type: "string" } },
    required: ["question"],
    additionalProperties: false
  }
};
const skill = {
  type: "function",
  name: "read_skill",
  description: "Read a named skill from the approved Mission Control catalog.",
  strict: true,
  parameters: {
    type: "object",
    properties: { name: { type: "string" } },
    required: ["name"],
    additionalProperties: false
  }
};

export async function runNativeContext(turn: Turn, writable: boolean, question?: string): Promise<string> {
  const { request, signal } = turn;
  const versions = new Map<string, string>();
  const input: unknown[] = [{ role: "user", content: request.prompt }];
  if (request.task.pendingNativeHandoff && question === undefined)
    input.push({
      role: "user",
      content: "A checked ticket revision is pending. Retry submit_ticket_changes before making further edits."
    });
  if (question !== undefined) input.push({ role: "user", content: "Read-only investigation: " + question });
  const tools = [
    ...workspaceTools(writable),
    {
      type: "namespace",
      name: "mission_control",
      description: "Ticket skills and research.",
      tools: question === undefined ? [skill, inspect, ...(turn.branch && writable ? [submit] : [])] : [skill]
    }
  ];
  for (let round = 0; round < (question === undefined ? 14 : 4); round++) {
    if (--turn.remaining < 0) throw new Error("Ticket model-call budget exhausted.");
    const response = await turn.http(planResource + "/responses", {
      method: "POST",
      headers: { authorization: "Bearer " + turn.token, "content-type": "application/json" },
      signal,
      redirect: "error",
      body: JSON.stringify({
        model: turn.model,
        input,
        store: false,
        stream: true,
        tools,
        include: ["reasoning.encrypted_content"],
        instructions:
          question === undefined
            ? instructions
            : "You are a read-only Mission Control sub-agent. Answer only the delegated question using the ticket context and workspace. Do not implement the parent task."
      })
    });
    const output = await readCompleted(
      response,
      (delta) => {
        if (question === undefined) {
          request.onOutput?.(delta);
          request.onEvent?.({ type: "text_delta", text: delta });
        }
      },
      (usage) => request.onEvent?.({ type: "usage", usageMode: "delta", usage })
    );
    const calls = output.filter((item) => item.type === "function_call");
    if (!calls.length) {
      const reply = output
        .flatMap((item) => item.content ?? [])
        .filter((item) => item.type === "output_text")
        .map((item) => item.text ?? "")
        .join("")
        .trim();
      if (!reply) throw new Error("ChatGPT completed without a ticket reply.");
      return reply;
    }
    input.push(...output);
    if (calls.length > 12) throw new Error("Too many workspace actions in one response.");
    for (const call of calls) {
      signal.throwIfAborted();
      if (!call.name || !call.call_id) throw new Error("Incomplete ChatGPT tool call.");
      const args = JSON.parse(call.arguments ?? "{}");
      const name = call.name;
      request.onActivity?.({
        label: question === undefined ? name : "Sub-agent: " + name,
        at: new Date().toISOString()
      });
      request.onEvent?.({ type: "tool_call", tool: name });
      let result: string;
      if (call.namespace === "mission_control" && name === "read_skill") {
        const run = request.runId ? {
          runId: request.runId,
          ...(request.task.projectId ? { projectId: request.task.projectId } : {})
        } : undefined;
        try {
          result = (await readSkillForRun(request.harnessRoot!, args.name, run, 64_000)).content;
        } catch (error) {
          if (!(error instanceof SkillSizeLimitError)) throw error;
          result = error.message;
        }
      } else if (call.namespace === "mission_control" && name === "delegate_readonly" && question === undefined) {
        if (
          typeof args.question !== "string" ||
          !args.question.trim() ||
          args.question.length > 4000 ||
          ++turn.children > 2
        )
          throw new Error("Read-only delegation limit reached.");
        result = (await runNativeContext(turn, false, args.question)).slice(0, 16000);
      } else if (
        call.namespace === "mission_control" &&
        name === "submit_ticket_changes" &&
        writable &&
        question === undefined &&
        turn.branch
      ) {
        const { checks, local } = await submitTicketChanges(request, turn.branch, turn.saved, signal);
        result = checks + (local ? "\nCommitted the ticket branch locally for review " : "\nSubmitted the ticket branch ") + turn.branch + ".";
      } else if (call.namespace === "workspace") {
        if (!writable && name === "write_file") throw new Error("Writes are unavailable in a read-only turn.");
        try {
          result = await workspaceCall(request.cwd, name, args, writable, versions, signal, () =>
            authorizeWrite(request, turn.branch!, signal, args.path, !turn.saved.has(args.path))
          );
          if (name === "write_file")
            turn.saved.set(args.path, createHash("sha256").update(args.content).digest("hex"));
        } catch (error) {
          signal.throwIfAborted();
          result =
            (error as NodeJS.ErrnoException).code === "ENOENT"
              ? "File not found. List the directory and retry."
              : "Workspace action failed. " +
                (error instanceof Error ? error.message.slice(0, 240) : "Check the path.");
        }
      } else throw new Error("Unexpected native agent tool.");
      request.onEvent?.({ type: "tool_result", tool: name });
      input.push({ type: "function_call_output", call_id: call.call_id, output: result });
    }
  }
  throw new Error("Mission Control Agent reached its turn limit.");
}
