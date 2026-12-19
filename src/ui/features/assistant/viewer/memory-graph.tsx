import { useEffect, useRef, useState } from "preact/hooks";
import type { drawGraph } from "./memory-plot.js";
import type { MemoryLink, MemorySubject, PersonalRecord } from "../../../../assistant/personal/contract.ts";

export function graphData(links: MemoryLink[], notes: PersonalRecord[] = []) {
  const subjects = new Map<string, MemorySubject>();
  const edges = links.map(({ subject, relation, object }) => {
    subjects.set(subject.id, subject);
    subjects.set(object.id, object);
    return { source: subject.id, target: object.id, value: relation };
  });
  for (const row of notes) {
    if (row.review || row.completed !== undefined || row.links?.length) continue;
    const id = "note:" + row.ref;
    subjects.set(id, { id, name: row.text });
  }
  return { nodes: [...subjects.values()], edges };
}

export function MemoryGraph({ graph, selected, open, inspect }: {
  graph: ReturnType<typeof graphData>;
  selected: string | undefined;
  open(id: string): void;
  inspect(index: number): void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const [failed, fail] = useState(false);
  const plot = useRef<ReturnType<typeof drawGraph> | undefined>(undefined);
  const data = JSON.stringify(graph);
  const handlers = useRef({ open, inspect, selected });
  handlers.current = { open, inspect, selected };
  useEffect(() => {
    const node = host.current!;
    let active = true;
    fail(false);
    void import("./memory-plot.js").then(({ drawGraph }) => {
      if (!active) return;
      plot.current = drawGraph(node, JSON.parse(data),
        id => handlers.current.open(id), index => handlers.current.inspect(index));
      plot.current.select(handlers.current.selected);
    }).catch(() => { if (active) fail(true); });
    return () => { active = false; plot.current?.dispose(); plot.current = undefined; };
  }, [data]);
  useEffect(() => { plot.current?.select(selected); }, [selected]);
  return <div ref={host} class="memory-canvas" role="img" aria-label="Memory graph">
    {failed && <p role="alert">Graph unavailable. Open List to see your memories.</p>}
  </div>;
}
