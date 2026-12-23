import { render } from "preact";
import { useState } from "preact/hooks";
import type { ActivitySurface } from "../../shared/assistant-visual.ts";
import { activityCatalogId } from "../../shared/visual-dataset.ts";
import { ActivityVisual } from "../features/assistant/viewer/activity-visual.js";
import "./sam.css";

const meetings: ActivitySurface = {
  version: "1.0",
  createSurface: {
    surfaceId: "c2d01b72-2cde-4e06-b5c9-134e0c48d54c",
    catalogId: activityCatalogId,
    components: [{
      id: "root", component: "BarChart", xAxis: 0, yAxis: 1, labels: "value", orientation: "vertical",
      series: {
        title: "Meeting hours this week",
        columns: [{ label: "Day", kind: "text" }, { label: "Hours", kind: "number" }],
        rows: [["Mon", 3], ["Tue", 2], ["Wed", 4], ["Thu", 1], ["Fri", 2]],
      },
    }],
  },
};

const prompts = {
  calendar: "What’s on my calendar?",
  chart: "Show meeting hours",
  reminder: "Remind me to send notes",
};

export function SamDemo() {
  const [topic, ask] = useState<keyof typeof prompts>("calendar");
  const [scheduled, schedule] = useState(false);

  return <main class="sam-demo">
    <nav aria-label="Demo">
      <a href="./">← Dashboard</a>
      <a href="../docs/guides/sam.html">Set up Sam</a>
      <button onClick={() => { schedule(false); ask("calendar"); }}>Reset</button>
    </nav>
    <h1>Sam</h1>
    <p>Interactive demo · Fictional data and preset replies. No notifications.</p>
    <div class="sam-prompts">
      {Object.entries(prompts).map(([key, label]) =>
        <button aria-pressed={topic === key} onClick={() => ask(key as keyof typeof prompts)}>{label}</button>)}
    </div>
    <section aria-label="Conversation" aria-live="polite">
      <p class="sam-question">{prompts[topic]}</p>
      <strong>Sam</strong>
      {topic === "calendar" && <>
        <p>Tuesday has two events. You have two hours free between them.</p>
        <dl>
          <dt>10:00 to 11:00</dt><dd>Design review</dd>
          <dt>13:00 to 14:00</dt><dd>Lunch with Maya</dd>
        </dl>
      </>}
      {topic === "chart" && <div class="personal">
        <p>Thursday is your lightest day, with just one hour of meetings.</p>
        <ActivityVisual visual={meetings} />
      </div>}
      {topic === "reminder" && (scheduled ? <p>You already have a reminder for the review notes.</p> : <>
        <p>Remind you to send the design review notes on Tuesday at 11:15?</p>
        <button onClick={() => schedule(true)}>Confirm</button>
        <button onClick={() => ask("calendar")}>Cancel</button>
      </>)}
    </section>
    <div role="status">
      {scheduled && <div class="sam-schedule">
        <span><strong>Reminder set</strong> · Tuesday at 11:15<br />Send design review notes</span>
        <button onClick={() => { schedule(false); ask("calendar"); }}>Remove</button>
      </div>}
    </div>
  </main>;
}

export function mountSamDemo() {
  document.title = "Try Sam · Mission Control";
  const root = document.getElementById("app")!;
  root.className = "sam-scroll";
  root.replaceChildren();
  render(<SamDemo />, root);
}
