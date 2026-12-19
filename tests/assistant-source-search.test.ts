import { expect, it } from "vitest";
import { readSources, selectSources } from "../src/assistant/personal/source-search.ts";

it("searches an arbitrary collection list in bounded batches and keeps failures separate from empty results", async () => {
  const sources = Array.from({ length: 11 }, (_, i) => ({ account: "studio", collection: "project-" + i }));
  const selected = selectSources([...sources, { account: "private", collection: "project-1" }], "studio", undefined);
  let active = 0;
  let peak = 0;
  const { results, unavailable } = await readSources(selected, new AbortController().signal, async source => {
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    if (source.collection === "project-2") throw Error("offline");
    return source.collection === "project-10" ? ["release notes"] : [];
  });
  expect(peak).toBeLessThan(sources.length);
  expect(unavailable).toEqual([sources[2]]);
  expect(results.map(row => row.source)).toEqual(sources.filter(source => source !== sources[2]));
  expect(results.at(-1)?.value).toEqual(["release notes"]);
});
