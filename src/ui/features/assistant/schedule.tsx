import { icon } from "@ui/shell/icons.js";
import { useState } from "preact/hooks";
import type { AssistantSimulation } from "../../../shared/assistant-simulation.ts";
import type { Lifecycle } from "./lifecycle.js";
import { Activity } from "./activity.js";

export function Schedule({ data, close, model }: { model: Lifecycle; data: AssistantSimulation; close: () => void }) {
  const [filter, select] = useState("Upcoming");
  const paused = model.item?.state === "paused" || model.item?.state === "attention";
  const watch = data.automation || data.reminder ? [] : [{ time: "09:30", title: "Check open PRs", source: "Weekdays · Mission Control" }];
  const tomorrow = [
    { time: "08:30", title: "Morning briefing", source: "Daily · Sam" },
    { time: "17:00", title: "Weekly project recap", source: "Weekly · Sam" }
  ];
  const today = [
    ...watch,
    ...data.observations.filter(o => !o.tombstone).map(o => ({ time: o.start.slice(11, 16), title: o.label, source: "Once · " + o.caption })),
    { time: "16:00", title: "Follow up on the studio quote", source: "Once · Sam" },
  ];
  function group(day: string, entries: typeof today) {
    return entries.length ? <><h3>{day}</h3>{entries.map((entry, index) =>
      <div key={index} class="line"><time>{entry.time}</time><span>{entry.title}<small>{entry.source}</small></span></div>)}</> : null;
  }
  return <aside id="schedule" aria-label="Schedule">
    <div class="between"><h2>Schedule</h2><button id="closeSchedule" aria-label="Close schedule" onClick={close}>
      <span class="ic" aria-hidden="true" dangerouslySetInnerHTML={{ __html: icon("x", 17) }} /></button></div>
    <div class="filters">{["Upcoming", "Recurring", "Paused"].map(name =>
      <button key={name} aria-pressed={filter === name} onClick={() => select(name)}>{name}</button>)}</div>
    <Activity model={model} visible={filter !== "Paused" || paused} />
    {filter !== "Paused" ? <>
      <small>You · Scheduled · Europe/Amsterdam</small>
      {group("Thu, 17 Dec", filter === "Upcoming" ? today : watch)}
      {group("Fri, 18 Dec", tomorrow)}
    </> : !paused && <p>No paused activities.</p>}
  </aside>;
}
