import type { graphData } from "./memory-graph.tsx";

export function rowSpacing(height: number, rows: number) {
  return Math.max(84, Math.floor(Math.min(164, (height - 128) / Math.max(1, rows - 1))));
}

export function graphRows({ nodes, edges }: ReturnType<typeof graphData>, columns: number) {
  const neighbors = new Map(nodes.map(node => [node.id, new Set<string>()]));
  for (const { source, target } of edges) {
    neighbors.get(source)!.add(target);
    neighbors.get(target)!.add(source);
  }
  const sorted = [...nodes].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const order = new Map(sorted.map(({ id }, index) => [id, index]));
  const adjacent = new Map([...neighbors].map(([id, ids]) =>
    [id, [...ids].sort((a,b) => order.get(a)! - order.get(b)!)]));
  function walk(start: string) {
    const queue = [start];
    const parent = new Map([[start, start]]);
    const depth = new Map([[start, 0]]);
    const levels: string[][] = [];
    for (const id of queue) {
      const index = depth.get(id)!;
      (levels[index] ??= []).push(id);
      for (const next of adjacent.get(id)!) {
        if (parent.has(next)) continue;
        parent.set(next, id);
        depth.set(next, index + 1);
        queue.push(next);
      }
    }
    return { levels, parent, last: queue.at(-1)! };
  }
  const seen = new Set<string>();
  const groups: string[][][] = [];
  const notes: string[] = [];
  for (const { id } of sorted) {
    if (seen.has(id)) continue;
    if (!adjacent.get(id)!.length) {
      notes.push(id);
      continue;
    }
    // Two breadth-first walks approximate the diameter even when a group has cycles.
    const path = walk(walk(id).last);
    let center = path.last;
    for (let i = 0; i < Math.floor(path.levels.length / 2); i++) center = path.parent.get(center)!;
    const { levels } = walk(center);
    for (const level of levels) for (const item of level) seen.add(item);
    groups.push(levels);
  }
  const rows: string[][] = [];
  for (const level of [...groups.flat(), notes]) {
    for (let i = 0; i < level.length; i += columns) rows.push(level.slice(i, i + columns));
  }
  return rows;
}

type Point = { x: number; y: number };

export function edgeCurve(from: Point, to: Point, points: Iterable<Point>, parallel = 0) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const length = Math.hypot(dx, dy);
  if (!length) return;
  const obstacles = [];
  for (const point of points) {
    const x = point.x - from.x;
    const y = point.y - from.y;
    const t = (x * dx + y * dy) / (length * length);
    if (t <= 0 || t >= 1 || point === from || point === to) continue;
    const distance = (x * dy - y * dx) / length;
    // ECharts offsets the quadratic control point by curveness times the edge length.
    obstacles.push({ distance, weight: 2 * t * (1 - t) });
  }
  if (!obstacles.some(item => Math.abs(item.distance) < 26)) return;
  const direction = Math.sign(dx || dy);
  let best = 0;
  let clearance = 0;
  const offset = 88 + 56 * parallel;
  for (const bend of [offset, -offset, offset + 28, -offset - 28]) {
    const shift = direction * bend;
    const gap = obstacles.reduce((min, item) => Math.min(min, Math.abs(item.distance - item.weight * shift)), Infinity);
    if (gap > clearance) {
      best = shift / length;
      clearance = gap;
      if (gap >= 36) break;
    }
  }
  return best;
}
