import { h } from "preact";
import { renderToString } from "preact-render-to-string";
import { ArtifactDocument, artifactTables, compareArtifacts, tableCsv } from "../src/ui/features/tasks/detail/workflow/panel/artifact-document.tsx";

it("renders Markdown and tables without loading remote images or executing HTML", () => {
  const html = renderToString(h(ArtifactDocument, {
    source: "# Report\n\n<script>alert(1)</script>\n\n![tracking](https://example.com/pixel)\n\n| Item | Source |\n| --- | --- |\n| Finding | [Evidence](https://example.com/a) |"
  }));
  expect(html).toContain("<h2>");
  expect(html).toContain("<table");
  expect(html).toContain("https://example.com/a");
  expect(html).not.toContain("<script");
  expect(html).not.toContain("<img");
});

it("reports changed sources and safely escapes spreadsheet cells", () => {
  const diff = compareArtifacts("Old [source](https://example.com/a)", "New [source](https://example.com/b)");
  expect(diff.added).toContain("New [source](https://example.com/b)");
  expect(diff.removed).toContain("Old [source](https://example.com/a)");
  expect(diff.sources).toEqual({ added: ["https://example.com/b"], removed: ["https://example.com/a"] });
  expect(tableCsv([["=SUM(A1)", "a,\"b", "  +cmd", "plain"]])).toBe(
    "\"'=SUM(A1)\",\"a,\"\"b\",\"'  +cmd\",\"plain\"\r\n"
  );
});

it("keeps repeated line changes and exports nested tables", () => {
  expect(compareArtifacts("row\nrow\n", "row\n").removed).toEqual(["row"]);
  const tables = artifactTables("> | Name | Value |\n> | --- | --- |\n> | A | B |");
  expect(tables).toEqual([[ ["Name", "Value"], ["A", "B"] ]]);
  expect(tableCsv(tables[0]!)).toContain('"A","B"');
});
