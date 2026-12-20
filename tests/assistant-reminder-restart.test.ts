import { expect, it, onTestFinished, vi } from "vitest";
import { headers, setup, tool } from "./fixtures/assistant-personal.ts";
import { desktopReminder } from "../src/assistant/personal/desktop-reminder.ts";

it("recovers a confirmed reminder after a service restart without a browser session", async () => {
  const due = Date.UTC(2027, 0, 3, 0, 15);
  const clock = vi.spyOn(Date, "now").mockReturnValue(due - 60_000);
  onTestFinished(() => { clock.mockRestore(); });
  const deliver = vi.mocked(desktopReminder!).mockResolvedValue(true);
  const script: object[] = [
    tool("propose_reminder", { text: "Collect the parcel", when: new Date(due).toISOString() }),
  ];
  const { enter, restart, requests } = await setup(undefined, script);
  await restart("same");
  const post = await enter();
  const auth = headers((await (await post("inbox")).json()).personal.context);
  expect((await post("chat", { text: "Remind me to collect the parcel" }, auth)).status).toBe(204);
  const { proposal } = (await (await post("inbox")).json()).personal;
  expect(proposal.desktop).toBe(true);
  expect(deliver).not.toHaveBeenCalled();
  expect((await post("personal/confirm", undefined, { ...auth, "X-Target": proposal.ref })).status).toBe(204);
  await post("lock");
  clock.mockReturnValue(due + 10 * 60_000);
  await restart("same");
  await vi.waitFor(() => expect(deliver).toHaveBeenCalledWith({ late: true, count: 1 }));
  await restart("same");
  const reopened = await enter();
  const { personal } = await (await reopened("inbox")).json();
  expect(personal.reminders).toMatchObject([{ state: "handed-off", late: true }]);
  expect(deliver).toHaveBeenCalledTimes(1);
  script.push(tool("read_schedule", {}));
  expect((await reopened("chat", { text: "What happened to the reminder?" }, headers(personal.context))).status).toBe(204);
  const last = requests.at(-1) as { body: { messages: { role: string; content: string }[] } };
  const result = last.body.messages.find(message => message.role === "tool");
  expect(JSON.parse(result!.content).reminders).toMatchObject([
    { text: "Collect the parcel", due, state: "handed-off", late: true },
  ]);
});
