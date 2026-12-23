import { viewerUrl } from "@ui/app/assistant-host.js";
import { simulationActive } from "@ui/app/assistant-capability.js";
import { render } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { ui } from "@ui/app/state.js";
import { api } from "@ui/data/api.js";
import type { AssistantSimulation } from "../../../shared/assistant-simulation.ts";
import { simulationReader } from "./reader.js";
import { Assistant } from "./view.js";
import "./assistant.css";

function enabled() {
  return ui.assistantEnabled && ui.view === "assistant";
}

function Page({ refresh }: { refresh: number }) {
  const [reader] = useState(() => simulationReader(signal =>
    api<AssistantSimulation>("/api/assistant", { signal, cache: "no-store" })));
  const [data, setData] = useState<AssistantSimulation | null>();
  const active = useRef(true);

  async function check(fresh = true) {
    if (!active.current || !enabled()) return null;
    const result = await reader.read(fresh);
    if (!active.current || !enabled()) return null;
    setData(result);
    return result;
  }

  useLayoutEffect(() => {
    const refreshOnFocus = () => { void check(); };
    window.addEventListener("focus", refreshOnFocus);
    return () => {
      active.current = false;
      window.removeEventListener("focus", refreshOnFocus);
      reader.cancel();
    };
  }, [reader]);
  useLayoutEffect(() => { void check(false); }, [refresh]);

  return <Assistant data={data} check={check} retry={() => { setData(undefined); void check(); }} />;
}

function Embedded({ origin }: { origin: string }) {
  return <>
    <iframe class="sam-frame" title="Sam" src={viewerUrl(origin)} referrerPolicy="no-referrer"
      sandbox="allow-scripts allow-same-origin allow-forms allow-top-navigation-by-user-activation" />
    {ui.simulationEnabled && <a class="btn" href="/?simulation=1#/assistant">Open simulation</a>}
  </>;
}

let refresh = 0;
export function renderAssistant() {
  const root = document.getElementById("viewContent");
  if (!root || !enabled()) return;
  render(ui.viewerOrigin && !simulationActive() ? <Embedded origin={ui.viewerOrigin} /> : <Page refresh={++refresh} />, root);
}
