import { graphRows, rowSpacing, edgeCurve } from "../src/ui/features/assistant/viewer/memory-layout.ts";
import {expect, it} from "vitest";
import { graphData } from "../src/ui/features/assistant/viewer/memory-graph.tsx";

it("draws distinct nodes with matching labels and preserves directed edges", () => {
  const subject = { id: "p", name: "Project" };
  const links = ["a","b"].map(id => ({subject, relation: "requires", object: {id, name:"Approval"}}));
  const graph = graphData(links);
  expect(graph.nodes.map(row => row.id)).toEqual(["p","a","b"]);
  expect(graph.edges).toMatchObject([{source:"p",target:"a"}, {source:"p",target:"b"}]);
});

it("shows standalone memories without inventing relationships and omits retired notes", () => {
  const note = { ref: "n", text: "Check fuel levels", origin: "chat" as const, kind: "fact" as const, at: 1 };
  const graph = graphData([], [note, { ...note, ref: "r", review: "expired" }, { ...note, ref: "c", completed: 2 }]);
  expect(graph.nodes).toEqual([{ id: "note:n", name: note.text }]);
  expect(graph.edges).toEqual([]);
});

it("orders connected layers consistently across input order without filling missing family links", () => {
  const links = [["Holiday", "Hill"], ["Holiday", "Lake"], ["Birthday", "Hill"], ["Jo", "Lake"],
    ["Kai", "Jo"], ["Liv", "Kai"]].map(([a,b]) => ({
    subject: { id: a!, name: a! }, relation: "related to", object: { id: b!, name: b! },
  }));
  const note = { ref: "n", text: "Standalone", origin: "chat" as const, kind: "fact" as const, at: 1 };
  const graph = graphData(links, [note]);
  const rows = graphRows(graph, 3);
  expect(rows).toEqual(graphRows(graphData(links.reverse(), [note]), 3));
  expect(rows[0]).toEqual(["Lake"]);
  expect(rows.at(-1)).toEqual(["note:n"]);
  expect(new Set(rows.flat()).size).toBe(8);
  expect(graph.edges).toHaveLength(6);
  expect(graph.edges).not.toContainEqual(expect.objectContaining({ source: "Kai", target: "Hill" }));
});

it("reserves clearance for wrapped names even in a short view", () => {
  expect(rowSpacing(400, 10)).toBeGreaterThanOrEqual(80);
  expect(rowSpacing(800, 4)).toBeLessThanOrEqual(200);
});

it("routes long connections around intervening nodes in either direction and leaves clear edges straight", () => {
  const a = { x: 310, y: 134 };
  const b = { x: -310, y: 134 };
  const middle = { x: 0, y: 134 };
  const points = [a, b, middle];
  const curve = edgeCurve(a, b, points)!;
  expect(Math.abs(curve * (b.x - a.x) / 2)).toBeGreaterThan(30);
  expect(edgeCurve(b, a, points)).toBe(-curve);
  const another = edgeCurve(b, a, points, 1)!;
  expect(Math.abs((another + curve) * 310)).toBeGreaterThan(20);
  expect(edgeCurve(middle, b, points)).toBeUndefined();
  const top = { x: 0, y: 0 };
  const bottom = { x: 0, y: 268 };
  expect(edgeCurve(top, bottom, [top, middle, bottom])).toBeTruthy();
});
