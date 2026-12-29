import { render } from "preact";
import { viewerSession } from "@ui/features/assistant/viewer/session.js";
import { Reader } from "./reader.js";
import "../../../theme.css";
import { Sun } from "../topic.js";
import "../assistant.css";
import "../gate.css";
import "./viewer.css";
import { PrivateRail } from "./recent-chats.js";
import { PersonalReader } from "./personal.js";

const root = document.getElementById("viewer")!;
const theme = matchMedia("(prefers-color-scheme: light)");
function appearance() {
  document.documentElement.dataset["theme"] = theme.matches ? "light" : "dark";
}
theme.addEventListener("change", appearance);
appearance();

function Locked({ message }: { message: string }) {
  return <main class="sam private gate">
    <section>
      <h1><Sun />Sam</h1>
      {message && <p role="alert">{message}</p>}
      <button class="gate-action" onClick={() => void session.open()}>{message ? "Try again" : "Reconnect"}</button>
    </section>
  </main>;
}

const session = viewerSession((state, message = "") => {
  if (location.hash === "#recent") {
    render(typeof state !== "string" && state.personal && state.chat
      ? <PrivateRail chat={state.chat} dashboard={state.personal.dashboard} />
      : null, root);
    return;
  }
  if (state === "locked") {
    render(<Locked message={message} />, root);
    root.querySelector("button")?.focus();
  } else if (typeof state === "string") {
    render(<main class="sam private loading">
      <p role="status">{state === "connecting" ? "Connecting…" : "Reconnecting…"}</p>
      <button onClick={() => session.lock()}>Cancel</button>
    </main>, root);
  } else if (state.personal && state.chat) {
    render(<PersonalReader initialPage="today" change={session.change} report={session.report} act={session.act} key={state.personal.context} profile={state.personal} slack={session.slack} drive={session.drive} engineering={session.engineering} knowledge={session.knowledge} briefings={session.briefings} tickets={session.tickets} chat={state.chat}
      send={session.send} clearChat={session.clearChat} />, root);
  } else if (state.health.coverage === "interactive") {
    render(<main class="sam private loading"><p role="status">Updating sources…</p></main>, root);
  } else {
    render(<Reader clearChat={session.clearChat} snapshot={state} records={session.records} control={session.control} memory={session.memory} checks={session.checks} send={session.send}
      notify={session.report} />, root);
  }
});
if (window.parent === window.top && !window.opener) void session.open();
