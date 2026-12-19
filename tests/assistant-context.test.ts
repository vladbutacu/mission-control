import { expect, it, vi } from "vitest";
import { createContext } from "../src/assistant/context.ts";

const wake = {
  now: "2027-01-01T10:00:00Z",
  trigger: { id: "event", text: "Check P42 shipment" },
  sources: {
    mail: [
      { id: "other", text: "Shipment P24" },
      { id: "notice", text: "Shipment P42", version: 3, secret: "hidden" },
    ],
    calendar: null,
    tasks: [],
  },
};

it("selects the exact reference and reports available, missing and empty snapshots", () => {
  const context = createContext(wake, vi.fn());
  expect(context.initial()).toEqual({
    evidence: [{ source: "mail", id: "notice", text: "Shipment P42", version: 3 }],
    coverage: { mail: "available", calendar: "unavailable", tasks: "empty" },
  });
  expect(context.reads()).toEqual(["mail", "calendar", "tasks"]);
  expect(context.ids()).toEqual(["event", "notice"]);
});

it("expands the best match from prior work by reference", () => {
  const context = createContext({
    ...wake, trigger: { id: "due", text: "Review" }, previous: "Orchid supply",
    sources: {
      mail: [{ id: "first", text: "Orchid supply P42" }, { id: "noise", text: "The rain" }],
      tasks: [{ id: "linked", text: "P42 ready" }],
    },
  }, vi.fn());
  expect(context.initial().evidence.map(item => item.id)).toEqual(["first", "linked"]);
});

it("refines from one checked snapshot and rejects unauthorized disclosure", () => {
  const access = vi.fn(() => wake.sources.mail);
  let granted = false;
  const check = () => { if (!granted) throw Error("revoked"); };
  const input = { ...wake, sources: { get mail() { return access(); } } };
  expect(() => createContext(input, check)).toThrow("revoked");
  expect(access).not.toHaveBeenCalled();
  granted = true;
  const context = createContext(input, check);
  context.initial();
  expect(() => context.read("other")).toThrow();
  expect(context.search("P24").evidence).toEqual([{ source: "mail", id: "other", text: "Shipment P24" }]);
  expect(context.read("other").text).toBe("Shipment P24");
  expect(context.search("nothing").evidence).toEqual([]);
  expect(() => context.search("x".repeat(257))).toThrow();
  expect(access).toHaveBeenCalledTimes(1);
  granted = false;
  for (const disclose of [context.initial, context.ids, () => context.search("P24"), () => context.read("other")]) {
    expect(disclose).toThrow("revoked");
  }
});

it("rejects ambiguous identities and bounds the evidence list", () => {
  const mail = Array.from({ length: 10 }, (_, n) => ({ id: String(n), text: "Shipment P42" }));
  const context = createContext({ ...wake, sources: { mail } }, vi.fn());
  expect(context.initial().evidence).toHaveLength(6);
  mail.push(wake.trigger);
  expect(() => createContext({ ...wake, sources: { mail } }, vi.fn())).toThrow();
});

it("follows a shared name across snapshots and keeps compound references distinct", () => {
  const context = createContext({
    ...wake, trigger: { id: "due", text: "P-42 shipment" },
    sources: {
      mail: [{ id: "first", text: "P-42 shipment to Baltica" }, { id: "other", text: "P-24 shipment" }],
      tasks: [{ id: "linked", text: "Baltica delayed" }],
    },
  }, vi.fn());
  expect(context.initial().evidence.map(item => item.id)).toEqual(["first", "linked"]);
});

it("allows exact inspection after a bounded search preview", () => {
  const text = "Private ".repeat(100);
  const context = createContext({ ...wake, sources: { tasks: [{ id: "T-1", text }] } }, vi.fn());
  expect(context.initial().evidence).toEqual([]);
  const preview = context.search("T-1").evidence[0];
  expect(preview?.text.length).toBeLessThan(text.length);
  expect(preview).toMatchObject({ truncated: true });
  expect(context.read("T-1")).toEqual({ source: "tasks", id: "T-1", text });
});

it("does not reintroduce a conflicting reference through a second hop", () => {
  const sources = {
    mail: [{ id: "first", text: "P42 shipment Baltica" }],
    tasks: [{ id: "other", text: "P24 Baltica" }],
  };
  const context = createContext({ ...wake, sources }, vi.fn());
  expect(context.initial().evidence.map(item => item.id)).toEqual(["first"]);
});

it("keeps exact links across sources without expanding through a generic term", () => {
  const sources = {
    mail: [{ id: "first", text: "P42 shipment meeting" }],
    calendar: [{ id: "second", text: "P42", version: 0 }],
    tasks: [{ id: "unrelated", text: "Board meeting" }],
  };
  const context = createContext({ ...wake, sources }, vi.fn());
  expect(context.initial().evidence.map(item => item.id)).toEqual(["first", "second"]);
  expect(context.read("second")).toEqual({ source: "calendar", id: "second", text: "P42", version: 0 });
});

it.each([-1, 0.5, Number.MAX_SAFE_INTEGER + 1])("rejects invalid version %s", version => {
  const sources = { mail: [{ id: "first", text: "P42", version }] };
  expect(() => createContext({ ...wake, sources }, vi.fn())).toThrow("invalid evidence");
});

it("finds adjacent words for a closed compound only in explicit search", () => {
  const record = { id: "store", text: "Book shop hours", version: 2 };
  const context = createContext({
    ...wake, trigger: { id: "event", text: "bookshop" }, sources: { mail: [record] },
  }, vi.fn());
  expect(context.initial().evidence).toEqual([]);
  expect(context.search("bookshop").evidence).toEqual([{ source: "mail", ...record }]);
});

it("ranks precise terms first and excludes conflicting references and nonadjacent pairs", () => {
  const mail = ["Book shop", "Bookshop", "Shop book", "Book and shop", "Notebook shop",
    "Book shops", "Book shop P24", "Book. Shop", "Book shop P42", "Book_shop"].map((text, i) => ({ id: String(i), text }));
  const context = createContext({ ...wake, sources: { mail } }, vi.fn());
  expect(context.search("bookshop P42").evidence.map(item => item.text)).toEqual([
    "Book shop P42", "Bookshop", "Book shop",
  ]);
});

it("finds a closed word for an adjacent pair without joining references or skipping words", () => {
  const sources = { tasks: [{ id: "store", text: "Raincoat" }, { id: "code", text: "ABCD42" }] };
  const context = createContext({ ...wake, sources }, vi.fn());
  expect(context.search("RAIN coat").evidence.map(item => item.id)).toEqual(["store"]);
  for (const query of ["rain and coat", "coat rain", "rain coatroom", "AB CD42"]) {
    expect(context.search(query).evidence).toEqual([]);
  }
});

it.each([
  ["streetcafe", "street cafe\u0301teria"],
  ["street cafe", "streetcafe\u0301teria"],
  ["streetcafe", "street cafe\u0338teria"],
  ["street cafe", "streetcafe\u0338teria"],
])("keeps combining marks inside whole words for %s and %s", (left, right) => {
  for (const [query, text] of [[left, right], [right, left]] as const) {
    const sources = { mail: [{ id: "store", text }] };
    expect.soft(createContext({ ...wake, sources }, vi.fn()).search(query).evidence).toEqual([]);
  }
});

it.each([
  ["streetcafé", "street cafe\u0301"],
  ["street café", "streetcafe\u0301"],
])("matches equivalent compound spellings for %s and %s", (left, right) => {
  for (const [query, text] of [[left, right], [right, left]] as const) {
    const sources = { mail: [{ id: "store", text }] };
    expect.soft(createContext({ ...wake, sources }, vi.fn()).search(query).evidence).toEqual([{ source: "mail", id: "store", text }]);
  }
});
