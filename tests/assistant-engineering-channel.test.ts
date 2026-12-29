import { once } from "node:events";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { prepareSam } from "../src/assistant/personal/start.ts";

it("shares only approved project evidence with the configured model and retires its chat context on revoke", async () => {
  const temp = await mkdtemp(join(tmpdir(), "sam-project-channel-"));
  onTestFinished(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, "state");
  await mkdir(root);
  await ensureHarnessRepository(root);
  const projects = ["Allowed", "Private"].map((name, i) => ({
    id: "p" + i, name, repoPath: "/" + i, status: "active", createdAt: "2026-01-01", updatedAt: "2026-01-01",
  }));
  const tasks = projects.map((p, i) => ({ id: "t" + i, projectId: p.id, title: "Ticket " + p.name,
    updatedAt: "2026-01-01T10:00:00.000Z", blockedReason: "Secret reason", description: "Secret body" }));
  const deliverable = { id: "report", projectId: "p0", title: "Report awaiting approval",
    updatedAt: "2026-01-01T10:00:00.000Z", resolution: "completed", artifactHandoff: { status: "pending" } };
  const pull = { ...deliverable, id: "pull", title: "Ready pull request", artifactHandoff: undefined,
    mergeRequest: { state: "open" }, forgeReview: { status: "ready", headRevision: "abcd", checkedAt: deliverable.updatedAt, number: 12 } };
  for (const [file, value] of [["projects", projects], ["tasks", [...tasks, deliverable, pull]]] as const) {
    await writeFile(join(root, "data/state", file + ".json"), JSON.stringify(value));
  }
  const requests: string[] = [];
  let pause = false;
  let waiting = false;
  let resume: () => void = () => { throw Error("Not waiting"); };
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push(body);
    const parsed = JSON.parse(body);
    const called = parsed.messages.some((m: { role: string }) => m.role === "tool");
    if (pause && called) await new Promise<void>(resolve => { resume = resolve; waiting = true; });
    const message = called ? { role: "assistant", content: "One blocked ticket." } : {
      role: "assistant", content: null, tool_calls: [{ type: "function", id: "call-status",
        function: { name: "project_status", arguments: "{}" } }],
    };
    res.end(JSON.stringify({ choices: [{ message }] }));
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  if (!address || typeof address === "string") throw Error("No address");
  const sam = await prepareSam({ inference: { name: "test", api: "openai-completions",
    model: "test-model", baseUrl: "http://127.0.0.1:" + address.port }, directory: join(temp, "history"),
    timeZone: "UTC" }, root);
  await sam.activate();
  sam.connect();
  onTestFinished(() => sam.stop());
  const dashboard = createServer((_, res) => res.writeHead(204).end()).listen(0, "127.0.0.1");
  await once(dashboard, "listening");
  onTestFinished(() => { dashboard.close(); dashboard.closeAllConnections(); });
  const port = dashboard.address();
  if (!port || typeof port === "string") throw Error("No dashboard");
  sam.pairDashboard("http://127.0.0.1:" + port.port);
  const response = await fetch(sam.origin + "/v1/session", { method: "POST",
    headers: { Origin: sam.origin, Authorization: "Bearer " + randomBytes(32).toString("hex") } });
  expect(response.status).toBe(200);
  const { token } = await response.json() as { token: string };
  let context = "";
  const post = (path: string, value?: unknown) => fetch(sam.origin + "/v1/" + path, { method: "POST",
    headers: { Origin: sam.origin, Authorization: "Bearer " + token, "Content-Type": "application/json",
      "X-Sam-Context": context }, ...(value !== undefined && { body: JSON.stringify(value) }) });
  async function inbox() {
    const data = await (await post("inbox")).json();
    context = data.personal.context;
    return data;
  }
  const initial = await inbox();
  expect(initial.personal.engineering.projects).toHaveLength(2);
  const preview = await (await post("project-access", { action: "preview", ref: "p0" })).json();
  expect((await post("project-access", { action: "confirm", ref: preview.ref })).status).toBe(204);
  const granted = await inbox();
  expect(granted.personal.briefings.projects).toEqual([{ id: "p0", name: "Allowed" }]);
  const briefing = await (await post("engineering-briefing", {
    action: "preview", request: "Every weekday at 9am", projects: ["p0"]
  })).json();
  const sample = await (await post("engineering-briefing", { action: "sample", ref: briefing.preview.ref })).json();
  expect(sample.sample).toContain("Ticket Allowed");
  expect(sample.sample).toContain("Report awaiting approval");
  expect(sample.sample).toContain("Ready pull request");
  expect(sample.sample).not.toMatch(/Ticket Private|Secret reason|Secret body/);
  expect(requests).toHaveLength(0);
  expect((await inbox()).personal.briefings.schedules).toEqual([]);
  const chat = granted.chat;
  const sent = await fetch(sam.origin + "/v1/chat", { method: "POST", headers: {
    Origin: sam.origin, Authorization: "Bearer " + token, "Content-Type": "application/json",
    "X-Sam-Context": context, "X-Chat-Id": chat.id, "X-Revision": String(chat.revision),
    "X-Draft-Revision": String(chat.draftRevision),
  }, body: JSON.stringify({ text: "What is blocked?" }) });
  expect(sent.status).toBe(204);
  const payload = requests.join("\n");
  expect(payload).toContain("Ticket Allowed");
  expect(payload).toContain("#/task/t0");
  expect(payload).not.toMatch(/Ticket Private|Secret reason|Secret body/);
  pause = true;
  const pending = fetch(sam.origin + "/v1/chat", { method: "POST", headers: {
    Origin: sam.origin, Authorization: "Bearer " + token, "Content-Type": "application/json",
    "X-Sam-Context": context, "X-Chat-Id": chat.id, "X-Revision": String((await inbox()).chat.revision),
    "X-Draft-Revision": String((await inbox()).chat.draftRevision),
  }, body: JSON.stringify({ text: "Check again" }) });
  await vi.waitFor(() => expect(waiting).toBe(true), { timeout: 10000 });
  expect((await post("project-access", { action: "revoke", ref: "p0" })).status).toBe(204);
  resume();
  expect((await pending).status).toBe(409);
  const revoked = await inbox();
  expect(revoked.chat.turns).toEqual([]);
  expect(revoked.personal.engineering.projects[0].granted).toBe(false);
}, 30000);
