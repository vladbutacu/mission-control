import { once } from "node:events";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { prepareSam } from "../src/assistant/personal/start.ts";

const scope = vi.hoisted(() => ({ value: "selected", unavailable: false, temporary: false }));
vi.mock("../src/assistant/personal/slack-inbox.ts", () => ({
  createSlackInbox: () => ({
    settings: async () => ({ mentions: [{ text: "private mention" }] }),
    close: vi.fn(), command: async () => ({ ok: true }), tick: async () => Infinity,
  })
}));
vi.mock("../src/assistant/personal/drive-access.ts", () => ({
  createDriveAccess: () => ({
    scope: () => scope.temporary ? "none" : scope.value, unavailable: () => scope.temporary, validate: async () => { if (scope.unavailable) throw Error("offline"); },
    settings: async () => ({ documents: [{ id: "selected" }] }), close: vi.fn(), command: async () => ({ ok: true }),
    tools: async () => [{ name: "read_drive_document", description: "Selected file",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      execute: async () => ({ state: "complete", source: { id: "selected", title: "Rollout",
        webViewLink: "https://docs.google.com/document/d/selected/edit", revisionId: "revision7",
        modifiedTime: "2026-03-02T10:00:00Z" }, text: "Ship on Friday." }) }]
  })
}));

it("keeps Slack private, cites the selected document and retires its history on revoke", async () => {
  const temp = await mkdtemp(join(tmpdir(), "sam-project-channel-"));
  onTestFinished(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, "state");
  await mkdir(root);
  await ensureHarnessRepository(root);
  const requests: string[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push(body);
    const parsed = JSON.parse(body);
    const message = parsed.messages.some((m: {role: string}) => m.role === "tool")
      ? { role: "assistant", content: "Ship on Friday." }
      : { role: "assistant", content: null, tool_calls: [{ type: "function", id: "read-doc",
        function: { name: "read_drive_document", arguments: "{}" } }] };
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
  expect(initial.personal.slack.mentions).toHaveLength(1);
  expect(initial.personal.drive.documents).toHaveLength(1);
  expect((await post("slack", {action: "refresh"})).status).toBe(200);
  expect((await post("drive", {action: "preview"})).status).toBe(200);
  const chat = initial.chat;
  const responseChat = await fetch(sam.origin + "/v1/chat", { method: "POST", headers: {
    Origin: sam.origin, Authorization: "Bearer " + token, "Content-Type": "application/json",
    "X-Sam-Context": context, "X-Chat-Id": chat.id, "X-Revision": String(chat.revision),
    "X-Draft-Revision": String(chat.draftRevision),
  }, body: JSON.stringify({ text: "When does the selected file say to ship?" }) });
  expect(responseChat.status).toBe(204);
  expect(requests).toHaveLength(2);
  expect(requests[1]).toContain("Friday");
  expect(requests.join(" ")).not.toContain("private mention");
  const saved = await inbox();
  expect(JSON.stringify(saved.chat.turns)).toContain("https://docs.google.com/document/d/selected/edit");
  expect(JSON.stringify(saved.chat.turns)).toContain("revision7");
  const previous = context;
  scope.unavailable = true;
  const failed = await post("inbox");
  expect(await failed.text()).not.toContain("Friday");
  scope.temporary = true;
  expect((await inbox()).chat.turns).toEqual([]);
  expect(context).not.toBe(previous);
  scope.temporary = false;
  scope.unavailable = false;
  expect(JSON.stringify((await inbox()).chat.turns)).toContain("Friday");
  scope.value = "none";
  expect((await post("slack", {action:"refresh"})).status).toBe(409);
  expect((await inbox()).chat.turns).toEqual([]);
  expect(context).not.toBe(previous);
});
