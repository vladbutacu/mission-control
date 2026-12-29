import { expect, it } from "vitest";
import { driveAnswer } from "../src/assistant/personal/drive-answer.ts";

async function reply(value: unknown) {
  const view = driveAnswer([{ name: "read_drive_document", description: "", parameters: {}, execute: async () => value }]);
  await view.tools[0]!.execute({}, new AbortController().signal);
  return view.cite("Ship Friday.");
}

it("quotes matching evidence and cites the document with its modification time", async () => {
  const source = { title: "Plan", modifiedTime: "2026-03-01T10:00:00Z", webViewLink: "https://docs.google.com/document/d/one/edit" };
  const answer = await reply({ state: "complete", source, text: "Introduction\nShip Friday.\nUnrelated notes." });
  expect(answer).toContain("“Ship Friday.”");
  expect(answer).toContain(source.modifiedTime);
  expect(answer).toContain(source.webViewLink);
  expect(answer).not.toContain("Introduction");
});

it("does not present a model guess as a document answer when the result is unusable", async () => {
  for (const result of [{ state: "partial" }, { state: "unavailable" }, { state: "unsupported" },
    { state: "complete", text: "" }]) {
    expect(await reply(result)).not.toContain("Ship Friday.");
  }
});
