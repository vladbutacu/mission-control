// @vitest-environment happy-dom
/* global document, HTMLElement, HTMLInputElement, KeyboardEvent */
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { Reader } from "../src/ui/features/assistant/viewer/reader.tsx";
import { viewerSession, type ReaderSnapshot } from "../src/ui/features/assistant/viewer/session.ts";

const root = document.createElement("div");
const base: ReaderSnapshot = {
  health: { protocol: 1, epoch: "worker", coverage: "synthetic", lastSuccess: null, mode: "ready" },
  items: [], conversation: true,
};
function show(turns: { text: string; answer: string }[], send = async () => {}, revision?: number) {
  if (!root.isConnected) document.body.append(root);
  const snapshot = { ...base, sampleChat: { turns, ...(revision !== undefined && { revision }) } };
  render(h(Reader, { snapshot, send }), root);
}

afterEach(() => {
  render(null, root);
  root.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("shows sample chat as plain text and follows new turns only", () => {
  const follow = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
  const turn = { text: "What changed?", answer: "First\n<img src=x>" };
  show([]);
  const input = root.querySelector(".composer input")!;
  const warning = document.getElementById(input.getAttribute("aria-describedby")!)!;
  expect(warning.textContent).toContain("Splash · Sample data only · Leave out personal details");
  expect(warning.closest('.composer, [hidden], [aria-hidden="true"]')).toBeNull();
  show([turn]);
  const log = root.querySelector('[role="log"]')!;
  expect(log.textContent).toContain(turn.answer);
  expect(log.querySelector("img")).toBeNull();
  expect(follow).toHaveBeenCalledTimes(1);
  show([{ ...turn }]);
  expect(follow).toHaveBeenCalledTimes(1);
  show([turn, { text: "Next?", answer: "Review it." }]);
  expect(follow).toHaveBeenCalledTimes(2);
  expect(log.textContent).toMatch(/What changed\?[\s\S]*Next\?.*Review it\./);
});

function type(field: HTMLInputElement, text: string) {
  return act(async () => {
    field.value = text;
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function submit(field: HTMLInputElement) {
  return act(async () => {
    const enter = new KeyboardEvent("keydown", { key: "Enter", cancelable: true, bubbles: true });
    if (field.dispatchEvent(enter)) field.form!.requestSubmit();
  });
}

function questions() {
  return Array.from(root.querySelectorAll('[role="log"] [aria-label="You"]'), node => node.textContent);
}

function thinking() {
  return Array.from(root.querySelectorAll('[role="status"]')).filter(node => /thinking/i.test(node.textContent ?? ""));
}

it.each(["HTTP", "snapshot"])("shows one pending exchange and preserves the next draft when %s arrives first", async first => {
  let complete!: () => void;
  const send = vi.fn(() => new Promise<void>(resolve => { complete = resolve; }));
  const previous = { text: "What changed?", answer: "One update." };
  const reply = { text: previous.text, answer: "Two updates." };
  show([previous], send);
  const field = root.querySelector<HTMLInputElement>(".composer input")!;
  field.focus();
  await type(field, previous.text);
  await act(async () => {
    const button = root.querySelector<HTMLElement>('[aria-label="Send message"]')!;
    button.focus();
    button.click();
  });
  const pending = () => {
    expect(questions()).toEqual([previous.text, previous.text]);
    expect(thinking()).toHaveLength(1);
    expect(thinking()[0]!.closest('[role="log"] [aria-label="Sam"]')).toBeTruthy();
    expect(thinking()[0]!.closest('[hidden], [aria-hidden="true"]')).toBeNull();
  };
  const answered = () => {
    expect(questions()).toEqual([previous.text, previous.text]);
    expect(thinking()).toHaveLength(0);
    const answers = root.querySelectorAll('[role="log"] [aria-label="Sam"]');
    expect(answers).toHaveLength(2);
    expect(answers[0]!.textContent).toContain(previous.answer);
    expect(answers[1]!.textContent).toContain(reply.answer);
  };
  pending();
  expect(send).toHaveBeenCalledWith({ text: previous.text });
  expect(document.activeElement).toBe(field);
  expect(field.value).toBe("");
  expect(field.readOnly).toBe(false);
  expect(field.disabled).toBe(false);
  await type(field, "What next?");
  await submit(field);
  expect(send).toHaveBeenCalledTimes(1);
  const snapshot = () => act(async () => show([previous, reply], send));
  if (first === "HTTP") {
    await act(async () => complete());
    pending();
    await submit(field);
    expect(send).toHaveBeenCalledTimes(1);
    await snapshot();
  } else {
    await snapshot();
    answered();
    await act(async () => complete());
  }
  answered();
  expect(field.value).toBe("What next?");
  expect(document.activeElement).toBe(field);
  expect(send).toHaveBeenCalledTimes(1);
});

it("keeps a failed sample chat draft for keyboard resubmission", async () => {
  let fail!: () => void;
  const send = vi.fn(async () => {}).mockImplementationOnce(() => new Promise<void>((_, reject) => { fail = reject; }));
  show([], send);
  const field = root.querySelector<HTMLInputElement>(".composer input")!;
  field.focus();
  await type(field, "Any conflicts?");
  await submit(field);
  expect(field.readOnly).toBe(false);
  expect(field.value).toBe("");
  expect(questions()).toEqual(["Any conflicts?"]);
  expect(thinking()).toHaveLength(1);
  await act(async () => fail());
  expect(field.value).toBe("Any conflicts?");
  expect(root.querySelector('[role="alert"]')?.textContent).toContain("Try again");
  expect(questions()).toEqual([]);
  expect(thinking()).toHaveLength(0);
  expect(send).toHaveBeenCalledTimes(1);
  await submit(field);
  expect(send).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenLastCalledWith({ text: "Any conflicts?" });
  expect(field.value).toBe("");
  expect(document.activeElement).toBe(field);
});

it("retries a failed turn without using or replacing the next draft", async () => {
  let fail!: () => void;
  const send = vi.fn(async () => {}).mockImplementationOnce(() => new Promise<void>((_, reject) => { fail = reject; }));
  show([], send);
  const field = root.querySelector<HTMLInputElement>(".composer input")!;
  await type(field, "First question");
  await submit(field);
  await type(field, "Second question");
  await act(async () => fail());
  expect(field.value).toBe("Second question");
  expect(thinking()).toHaveLength(0);
  expect(send).toHaveBeenCalledTimes(1);
  const retry = root.querySelector<HTMLElement>(".composer button[type=button]")!;
  expect(retry.textContent).toContain("First question");
  await act(async () => retry.click());
  expect(send).toHaveBeenLastCalledWith({ text: "First question" });
  expect(questions()).toEqual(["First question"]);
  expect(field.value).toBe("Second question");
  expect(document.activeElement).toBe(field);
});

it("keeps a saved reply if the acknowledgement is lost and ignores stale refreshes while waiting", async () => {
  let fail!: () => void;
  const send = vi.fn(() => new Promise<void>((_, reject) => { fail = reject; }));
  show([], send);
  const field = root.querySelector<HTMLInputElement>(".composer input")!;
  await type(field, "Who?");
  await submit(field);
  await act(async () => show([], send));
  expect(questions()).toEqual(["Who?"]);
  expect(thinking()).toHaveLength(1);
  await act(async () => show([{ text: "Who?", answer: "Sam." }], send));
  await act(async () => fail());
  expect(thinking()).toHaveLength(0);
  expect(questions()).toEqual(["Who?"]);
  expect(field.value).toBe("");
  expect(root.querySelector('[role="alert"]')).toBeNull();
});

it("recovers my question if another window added a different reply first", async () => {
  let fail!: () => void;
  const send = vi.fn(() => new Promise<void>((_, reject) => { fail = reject; }));
  show([], send, 4);
  const field = root.querySelector<HTMLInputElement>(".composer input")!;
  await type(field, "My question");
  await submit(field);
  await act(async () => show([{ text: "Other question", answer: "Other reply" }], send, 5));
  await act(async () => fail());
  expect(questions()).toEqual(["Other question"]);
  expect(field.value).toBe("My question");
  expect(root.querySelector('[role="alert"]')?.textContent).toContain("Try again");
});

it("recognizes my saved answer after another window's turn in the same update", async () => {
  const send = vi.fn(async () => {});
  const mine = { text: "My question", answer: "My answer" };
  const other = { text: "Other question", answer: "Other answer" };
  show([], send, 4);
  const field = root.querySelector<HTMLInputElement>(".composer input")!;
  await type(field, mine.text);
  await submit(field);
  await act(async () => show([other, mine], send, 6));
  expect(questions()).toEqual([other.text, mine.text]);
  expect(thinking()).toHaveLength(0);
  await type(field, "Next question");
  await submit(field);
  expect(send).toHaveBeenCalledTimes(2);
});

it.each(["", "New draft"])("retires a failed send when its saved answer arrives, keeping %j", async draft => {
  let fail!: () => void;
  const send = vi.fn(() => new Promise<void>((_, reject) => { fail = reject; }));
  const exchange = { text: "What changed?", answer: "One update." };
  show([], send, 2);
  const field = root.querySelector<HTMLInputElement>(".composer input")!;
  await type(field, exchange.text);
  await submit(field);
  if (draft) await type(field, draft);
  await act(async () => fail());
  expect(field.value).toBe(draft || exchange.text);
  expect(root.querySelector('[role="alert"]')).toBeTruthy();
  await act(async () => show([exchange], send, 3));
  expect(questions()).toEqual([exchange.text]);
  expect(field.value).toBe(draft);
  expect(root.querySelector('.composer [role="alert"],.composer button[type=button]')).toBeNull();
  expect(send).toHaveBeenCalledTimes(1);
});

it.each([0, 2])("never restores a pending question after clearing and receiving %i new replies", async count => {
  let fail!: () => void;
  const send = vi.fn(() => new Promise<void>((_, reject) => { fail = reject; }));
  show([{ text: "Earlier", answer: "Old answer" }], send, 2);
  const field = root.querySelector<HTMLInputElement>(".composer input")!;
  await type(field, "Delete this too");
  await submit(field);
  const newer = Array.from({ length: count }, (_, i) => ({ text: "New " + i, answer: "New answer" }));
  await act(async () => show(newer, send, 3 + count));
  await act(async () => fail());
  expect(questions()).toEqual(newer.map(row => row.text));
  expect(field.value).toBe("");
  expect(root.textContent).not.toContain("Delete this too");
  expect(root.querySelector('.composer [role="alert"]')).toBeNull();
});

it.each([true, false])("limits the extended timeout to sample chat (sample %s) and aborts on lock", async sample => {
  const snapshot = sample ? { ...base, sampleChat: { turns: [] } } : base;
  const display = vi.fn();
  const client = viewerSession(display);
  const updates = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode("update\n")); },
  });
  const timeout = vi.spyOn(AbortSignal, "timeout");
  const request = vi.fn()
    .mockResolvedValueOnce(Response.json({ token: "fixture", expiresAt: Date.now() + 90000 }))
    .mockResolvedValueOnce(new Response(updates))
    .mockResolvedValueOnce(Response.json(snapshot))
    .mockImplementationOnce((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal!.addEventListener("abort", () => reject(Error("Cancelled")), { once: true });
    }))
    .mockResolvedValue(new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", request);
  try {
    await client.unlock("fixture");
    await vi.waitFor(() => expect(display).toHaveBeenLastCalledWith(snapshot));
    const reply = client.send({ text: "What changed?" });
    const cancelled = expect(reply).rejects.toThrow("Cancelled");
    expect(timeout).toHaveBeenLastCalledWith(sample ? 65000 : 6000);
    client.lock();
    await cancelled;
  } finally { client.lock(); }
});
