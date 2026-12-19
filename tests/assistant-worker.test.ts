import { expect, it, vi } from "vitest";
import { reviewChange, reviewDue } from "../src/assistant/worker.ts";
import { approveMove, createWork, pauseWork, restoreWork, serializeWork, type WorkState } from "../src/assistant/work.ts";

function store(initial: WorkState) {
  let snapshot = serializeWork(initial);
  const load = () => restoreWork(snapshot);
  return { load, commit(version: number, next: WorkState) {
    if (load().version !== version) throw Error("stale");
    snapshot = serializeWork(next);
    return load();
  } };
}

const now = "2027-01-04T10:00:00.000Z";
const wake = { now, trigger: { id: "e1", text: "Reconsider my personal focus block." },
  sources: { calendar: [{ id: "c1", version: 3, text: "Private focus block" }] } };
function response(name: string, args: object) {
  return { status: 200, contentType: "application/json", text: JSON.stringify({
    object: "response", model: "qwen4-pi", status: "completed", store: false,
    output: [{ type: "function_call", status: "completed", call_id: name, name, arguments: JSON.stringify(args) }],
    usage: { input_tokens: 120, output_tokens: 64, total_tokens: 184, output_tokens_details: { reasoning_tokens: 8 } },
  }) };
}

it("keeps a proposed change inert across restart until the exact local approval", async () => {
  const calendar = { id: "c1", start: Date.parse(now) + 3600000, version: 3 };
  const host = store(createWork(calendar));
  const start = "2027-01-04T13:00:00.000Z";
  const send = vi.fn().mockResolvedValueOnce(response("read_calendar", {}))
    .mockResolvedValueOnce(response("assess", { status: "sufficient", sources: [] }))
    .mockResolvedValueOnce(response("finish", {
      note: "Would you like to move the focus block?", outcome: "suggest", channel: "inbox",
      evidence: ["e1", "c1"], move: { target: "c1", start },
    }));
  await reviewChange(host, wake, send);
  expect(host.load().calendar).toEqual(calendar);
  const approval = { approved: true, receipt: host.load().pending! };
  expect(approval.receipt).toMatchObject({ target: "c1", start: Date.parse(start), calendarVersion: 3 });
  host.commit(2, approveMove(host.load(), approval, Date.parse(now)));
  expect(host.load().calendar).toEqual({ id: "c1", version: 4, start: Date.parse(start) });
  expect(() => approveMove(host.load(), approval, Date.parse(now))).toThrow();
  await expect(reviewChange(host, wake, send)).rejects.toThrow("duplicate");
  expect(send).toHaveBeenCalledTimes(3);
});

it("revokes the next turn if work is paused from another handle", async () => {
  const host = store(createWork());
  const send = vi.fn().mockImplementationOnce(async () => {
    const current = host.load();
    host.commit(current.version, pauseWork(current, true));
    return response("read_calendar", {});
  }).mockResolvedValueOnce(response("finish", {
    note: "Check", outcome: "ask", channel: "inbox", evidence: ["e1", "c1"],
  }));
  await expect(reviewChange(host, wake, send)).rejects.toThrow();
  expect(send).toHaveBeenCalledOnce();
});

it("never attaches a fresh version to an old calendar record", async () => {
  const host = store(createWork({ id: "c1", version: 5, start: 5 }));
  const input = structuredClone(wake);
  const send = vi.fn().mockResolvedValueOnce(response("read_calendar", {}))
    .mockImplementationOnce(async () => {
      input.sources.calendar[0]!.version = 5;
      return response("assess", { status: "sufficient", sources: [] });
    })
    .mockResolvedValueOnce(response("finish", {
      note: "Move?", outcome: "suggest", channel: "inbox", evidence: ["e1", "c1"],
      move: { target: "c1", start: "2027-01-04T13:00:00.000Z" },
    }));
  await expect(reviewChange(host, input, send)).rejects.toThrow("invalid decision");
  expect(send).toHaveBeenCalledTimes(3);
  expect(host.load().pending).toBeUndefined();
});

it("resumes a timed investigation once and preserves its context on failure", async () => {
  const host = store(createWork());
  const revisit = "2027-01-04T11:00:00.000Z";
  const send = vi.fn().mockResolvedValueOnce(response("finish", {
    note: "Check for confirmation", outcome: "wait", revisit, channel: "inbox", evidence: ["e1"],
  })).mockRejectedValueOnce(Error("offline"));
  await reviewChange(host, wake, send);
  const reopened = store(host.load());
  expect(await reviewDue(reopened, now, wake.sources, send)).toBeUndefined();
  await expect(reviewDue(reopened, revisit, wake.sources, send)).rejects.toThrow("offline");
  expect(JSON.parse(JSON.parse(send.mock.calls[1]![0]).input[0].content[0].text).previous).toBe("Check for confirmation");
  expect(reopened.load()).toMatchObject({ incomplete: true, waiting: { reason: "Check for confirmation" } });
  expect(await reviewDue(reopened, revisit, wake.sources, send)).toBeUndefined();
  expect(send).toHaveBeenCalledTimes(2);
});

it("checks for pause between reads in one assessment", async () => {
  const host = store(createWork());
  const tasks = vi.fn(() => []);
  const sources = {
    ...wake.sources,
    get mail() {
      const current = host.load();
      host.commit(current.version, pauseWork(current, true));
      return [];
    },
    get tasks() { return tasks(); },
  };
  const send = vi.fn().mockResolvedValueOnce(response("read_calendar", {}))
    .mockResolvedValueOnce(response("assess", { status: "retrieve", sources: ["mail", "tasks"] }));
  await expect(reviewChange(host, { ...wake, sources }, send)).rejects.toThrow("revoked");
  expect(tasks).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledTimes(2);
});

it("excludes moves after an unresolved assessment even for an exact calendar match", async () => {
  const host = store(createWork({ id: "c1", version: 3, start: 5 }));
  const send = vi.fn().mockResolvedValueOnce(response("read_calendar", {}))
    .mockResolvedValueOnce(response("assess", { status: "unresolved", sources: [] }))
    .mockResolvedValueOnce(response("finish", {
      note: "Move?", outcome: "suggest", channel: "inbox", evidence: ["e1", "c1"],
      move: { target: "c1", start: "2027-01-04T13:00:00.000Z" },
    }));
  await expect(reviewChange(host, wake, send)).rejects.toThrow("invalid decision");
  const final = JSON.parse(send.mock.calls[2]![0]);
  expect(final.tools[0].parameters.properties).not.toHaveProperty("move");
  expect(JSON.parse(final.input[4].output)).toEqual({ coverage: { calendar: "complete" }, results: {} });
  expect(host.load().pending).toBeUndefined();
});
