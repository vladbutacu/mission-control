import { useEffect, useRef, useState } from "preact/hooks";
import { graphData, MemoryGraph } from "./memory-graph.js";
import { memoryKey, type MemoryLink, type PersonalRecord } from "../../../../assistant/personal/contract.ts";
import { EditRow } from "../../../shared/components/edit-row.js";

function links(row: PersonalRecord) {
  return !row.review && row.completed === undefined ? row.links ?? [] : [];
}

export function matchesMemory(row: PersonalRecord, term: string) {
  return memoryKey(row.text).includes(term) || links(row).some(({ subject, relation, object }) =>
    memoryKey(`${subject.name} ${relation} ${object.name}`).includes(term));
}

export function MemoryConnections({ rows, titles, date, edit }: {
  rows: PersonalRecord[];
  titles: Map<string, string>;
  date: Intl.DateTimeFormat;
  edit: (ref: string) => void;
}) {
  const [selected, select] = useState("");
  const keys = useRef<HTMLDivElement>(null);
  const [cursor, move] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  const groups = new Map<string, { link: MemoryLink; sources: Set<PersonalRecord> }>();
  for (const row of rows) {
    for (const link of links(row)) {
      const key = JSON.stringify([link.subject.id, memoryKey(link.relation), link.object.id]);
      const group = groups.get(key) ?? { link, sources: new Set<PersonalRecord>() };
      group.sources.add(row);
      groups.set(key, group);
    }
  }
  const entries = [...groups];
  const graph = graphData(entries.map(([, group]) => group.link), rows);
  const node = graph.nodes.find(item => item.id === selected);
  const edge = groups.get(selected);
  const related = entries.filter(([key, { link }]) => edge ? key === selected :
    link.subject.id === node?.id || link.object.id === node?.id);
  const sources = new Set(related.flatMap(([, group]) => [...group.sources]));
  const note = rows.find(row => node?.id === "note:" + row.ref);
  if (note) sources.add(note);
  useEffect(() => { heading.current?.focus({ preventScroll: true }); }, [selected]);
  function open(id: string) {
    move(id);
    select(id);
  }
  function close() {
    select("");
    requestAnimationFrame(() => keys.current?.querySelector<HTMLButtonElement>('[tabindex="0"]')?.focus({ preventScroll: true }));
  }
  if (!graph.nodes.length) return <p role="status">No active memories. Open List to see saved items.</p>;
  const targets = [
    ...graph.nodes.map(({ id, name }) => ({ id, label: name })),
    ...entries.map(([id, { link }]) => ({
      id, label: `${link.subject.name} ${link.relation} ${link.object.name}`,
    })),
  ];
  const current = Math.max(0, targets.findIndex(item => item.id === cursor));
  const endpoint = ({ id, name }: MemoryLink["subject"]) => id === selected ? <strong>{name}</strong> :
    <button type="button" onClick={() => select(id)}>{name}</button>;
  return <div class="memory-explorer" onKeyDown={event => {
    if (event.key === "Escape" && selected) close();
  }}>
    <div class="graph-keys" ref={keys} role="toolbar" aria-label="Memory nodes and connections">
      {targets.map(({ id, label }, index) => <button key={id} type="button" tabIndex={current === index ? 0 : -1}
        aria-label={`Open ${label}`} onFocus={() => move(id)} onClick={() => open(id)}
        onKeyDown={event => {
          const last = targets.length - 1;
          const next = {
            ArrowRight: index === last ? 0 : index + 1, ArrowLeft: index === 0 ? last : index - 1,
            Home: 0, End: last,
          }[event.key];
          if (next === undefined) return;
          event.preventDefault();
          keys.current?.querySelectorAll("button")[next]?.focus({ preventScroll: true });
        }}>{label}</button>)}
    </div>
    <MemoryGraph graph={graph} selected={node?.id} open={open} inspect={index => open(entries[index]![0])} />
    {(node || edge) && <section class="memory-panel" aria-label="Memory details">
      <div class="memory-heading">
        <h2 tabIndex={-1} ref={heading}>{note ? "Memory" : node?.name ?? "Connection"}</h2>
        <button type="button" aria-label="Close details" onClick={close}>×</button>
      </div>
      {related.map(([key, { link }]) => <div key={key} class="memory-relation">
        {endpoint(link.subject)} <span>{link.relation}</span> {endpoint(link.object)}
      </div>)}
      <h3>{sources.size === 1 ? "1 source" : `${sources.size} sources`}</h3>
      {[...sources].map(row => <EditRow key={row.ref} label={row.text} hintId={`source-${row.ref}`}
        hint={`${(row.chatId && titles.get(row.chatId)) || "Chat"} · ${date.format(row.at)}`}
        onOpen={() => edit(row.ref)} />)}
    </section>}
  </div>;
}
