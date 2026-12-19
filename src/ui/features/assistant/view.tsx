import { Schedule } from "./schedule.js";
import { Activity } from "./activity.js";
import { messageLimit, useLifecycle } from "./lifecycle.js";
import type { VNode } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { BackToInbox, BriefLink, Icon, InboxButton, Sun, Summary } from "./topic.js";
import { api } from "@ui/data/api.js";
import { simulatedStart, simulatedZone, wakeChoices, wakeLabel, type AssistantSimulation, type Deferral, type Feedback, type FeedbackReceipt } from "../../../shared/assistant-simulation.ts";
import { checkedReply, linkedAnswer, passedPreset, sameRevision } from "./reader.js";
import { Handoff } from "./handoff.js";
import { AutomationResult, useAutomation } from "./automation.js";
import { useReview } from "./review.js";
import { ProposedReply } from "./local-draft.js";
import { current, validateView } from "./catalog.js";
import { evidenceGroup } from "./evidence.js";

type Panel = "chat" | "list" | "history" | "decision";
type Props = {
  data: AssistantSimulation | null | undefined;
  retry: () => void;
  check: () => Promise<AssistantSimulation | null>;
  initial?: Panel;
};

function Evidence({ data }: { data: AssistantSimulation }) {
  const leaves = validateView(data);
  const { proposal, observations, scope, rows } = data;
  const consequence = scope.refs[observations.length];

  function fact(ref: string) {
    const index = scope.refs.indexOf(ref);
    const row = rows[index]!;
    const source = observations[index];
    return <div key={ref} class={source ? "" : "overlap"}>
      <span>{row.label}{source && <small>{source.source === "email" ? "Message time" : "Event date"} · {source.caption}</small>}</span>
      <b>{row.value}</b>
    </div>;
  }

  function group(derived: boolean) {
    return evidenceGroup(leaves, scope.refs, fact, ref => (ref === consequence) === derived);
  }

  return <>
    <Summary reasoning={<div class="facts">{group(true)}<p>{proposal.reason}</p></div>}>
      {proposal.heading}. {proposal.suggestion}.
    </Summary>
    <div class="facts">{group(false)}</div>
  </>;
}

function Result({ receipt }: { receipt: FeedbackReceipt }) {
  return <p role="status">Local rating · {receipt.decision === "dismiss" ? "Dismiss" : "Would approve"}</p>;
}

function Ratings({ data, check }: { data: AssistantSimulation; check: Props["check"] }) {
  const { feedback, proposal } = data;
  const sending = useRef(false);
  const [pending, setPending] = useState<Feedback | Deferral | null>(null);
  const [failed, fail] = useState(false);
  const [passed, setPassed] = useState(false);

  async function rate(choice: Pick<Feedback, "decision"> | Pick<Deferral, "decision" | "zone" | "wakeAt">) {
    if (!feedback || feedback.receipt || sending.current) return;
    sending.current = true;
    const body: Feedback | Deferral = pending ?? {
      version: 1, sessionId: feedback.sessionId, requestId: crypto.randomUUID(),
      proposalId: proposal.id, expectedRevision: proposal.revision, ...choice
    };
    setPending(body);
    fail(false);
    setPassed(false);
    try {
      await api("/api/assistant/feedback", {
        method: "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(15000)
      });
      const latest = await check();
      if (!(body.decision === "defer" ? latest?.feedback?.wake : latest?.feedback?.receipt)) fail(true);
    } catch (error) {
      if (error instanceof Error && ["rating_conflict", "session_mismatch", "stale_proposal"].includes(error.message)) {
        const current = await check();
        if (body.decision === "defer" && passedPreset(body, current)) {
          setPending(null);
          setPassed(true);
          return;
        }
      }
      fail(true);
    } finally {
      sending.current = false;
    }
  }

  if (feedback?.receipt) return <Result receipt={feedback.receipt} />;
  return <>
    <small class="effect">{feedback ? "Local rating only." : "Simulation only. Ratings are off."} {proposal.limit}</small>
    <div class="buttons">
      <button class="primary" disabled={!feedback || !!pending} onClick={() => void rate({ decision: "would_approve" })}>Would approve</button>
      <button disabled={!feedback || !!pending} onClick={() => void rate({ decision: "dismiss" })}>Dismiss</button>
    </div>
    {feedback && !feedback.wake && <div class="buttons">
      {wakeChoices(simulatedStart, Date.parse(proposal.validUntil))
        .filter(time => Date.parse(time) > (data.simulatedNow ?? simulatedStart))
        .map(wakeAt => <button key={wakeAt} disabled={!!pending}
          onClick={() => void rate({ decision: "defer", zone: simulatedZone, wakeAt })}>
          Defer to {wakeLabel(wakeAt, simulatedZone)}
        </button>)}
    </div>}
    {passed && <p role="alert">That time has passed. Choose another option.</p>}
    {pending && (failed ? <div role="alert">{pending.decision === "defer" ? "Deferral unconfirmed." : "Rating unconfirmed."}
      <button onClick={() => void rate(pending)}>Retry {pending.decision === "defer" ? "deferral" : "rating"}</button>
    </div> : <p role="status">Saving…</p>)}
  </>;
}

function Decision({ data, count, back, discuss, check }: {
  count: number; check: Props["check"];
  data: AssistantSimulation; back: () => void; discuss: () => void;
}) {
  const p = data.proposal;
  return <article class="reading">
    <div class="between">
      <BackToInbox count={count} onClick={back} />
      <button class="discuss" onClick={discuss}><Icon name="reply" />Discuss</button>
    </div>
    <h1>{p.title}</h1>
    <Evidence data={data} />
    <ProposedReply key={JSON.stringify([data.feedback?.sessionId, p.id, p.revision, p.state, p.from, p.destination, p.detail])}
      proposal={p} sessionId={p.state === "pending" ? data.feedback?.sessionId : undefined} />
    <Ratings key={data.feedback?.sessionId} data={data} check={check} />
  </article>;
}

type Topic = { id: string; revision: number; title: string };
type Exchange = { text: string; topic: Topic | null; discussedWake: string | null };

function Workspace({ data, check, initial = "chat", unavailable }: {
  unavailable: VNode | null;
  data: AssistantSimulation; check: Props["check"]; initial: Panel | undefined;
}) {
  const p = data.proposal;
  const receipt = data.feedback?.receipt;
  const withdrawn = p.state === "withdrawn";
  const wake = data.feedback?.wake;
  const open = p.state === "pending";
  const closed = withdrawn || p.state === "deferred" || p.state === "expired";
  const status = p.state === "expired" ? "Advice expired." : p.state === "deferred" && wake
    ? `Deferred until ${wakeLabel(wake.wakeAt, wake.zone)}` : "";
  const notice = useRef<HTMLHeadingElement>(null);
  const [panel, setPanel] = useState(initial);
  const [inbox, remember] = useState<Panel>("list");
  const [agenda, show] = useState(false);
  const [draft, type] = useState("");
  const editing = useRef(0);
  const pendingEdit = useRef(-1);
  const [topic, attach] = useState<Topic | null>(null);
  const [messages, append] = useState<Exchange[]>([]);
  const scroll = useRef<Record<Panel, number>>({ chat: 0, decision: 0, list: 0, history: 0 });
  const flow = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLInputElement>(null);
  const focus = useRef("");
  const chat = panel === "chat";
  const [mobile, setMobile] = useState(false);
  useLayoutEffect(() => {
    const media = window.matchMedia("(max-width: 850px)");
    const resize = () => setMobile(media.matches);
    resize();
    media.addEventListener("change", resize);
    return () => media.removeEventListener("change", resize);
  }, []);

  const action = useRef(0);
  const [handoffFailed, failHandoff] = useState(false);
  useLayoutEffect(() => { if (panel !== "list") failHandoff(false); }, [panel]);
  const review = useReview(data, panel === "list" && !unavailable && !(agenda && mobile), action, check);
  const authoring = data.automation === true && review.available;
  const model = useLifecycle(data, check);
  const canPlan = chat && !topic && !model.selected && !unavailable && (authoring || !!data.reminder);
  const automation = useAutomation(data, canPlan, check);
  const planning = canPlan && automation.planning;
  const managing = model.enabled && !planning && !topic;
  const message = planning ? automation.message : draft;
  const count = Number(open) + Number(review.available);
  const listFocus = receipt ? "#decisionHistory" : ".queue button";
  const previous = useRef(p);
  const [changed, warn] = useState(false);
  useLayoutEffect(() => {
    if (sameRevision(previous.current, p)) {
      if (previous.current.state !== p.state && closed) {
        action.current++;
        remember("list");
        if (panel === "decision") {
          focus.current = "#adviceStatus";
          setPanel("list");
        }
      }
      previous.current = p;
      return;
    }
    previous.current = p;
    action.current++;
    if (withdrawn && (panel === "decision" || topic || document.activeElement?.closest(".queue, .suggestion"))) {
      if (!(agenda && mobile)) notice.current?.focus();
    }
    warn(true);
    remember("list");
    if (panel === "decision") setPanel("list");
  }, [p]);

  async function inspect(next: Panel, selector = "") {
    const sequence = ++action.current;
    const latest = await check();
    if (!latest || sequence !== action.current || !sameRevision(p, latest.proposal)) return;
    if (next === "decision" && ["deferred", "expired"].includes(latest.proposal.state)) {
      go("list", "#adviceStatus");
      return;
    }
    if (next === "chat") model.select(null);
    if (next === "chat") attach({ id: p.id, title: p.title, revision: p.revision });
    if (next === "decision") warn(false);
    go(next, selector);
  }

  async function submit() {
    if (planning) {
      if (!authoring) return;
      box.current?.focus();
      return automation.submit();
    }
    const text = draft.trim();
    const edit = editing.current;
    const sequence = action.current;
    if ((topic && closed) || !text || pendingEdit.current === edit) return;
    if (managing) {
      box.current?.focus();
      if (await model.ask(text) && editing.current === edit) type("");
      return;
    }
    pendingEdit.current = edit;
    const allowed = !topic || await checkedReply(topic, check);
    if (pendingEdit.current === edit) pendingEdit.current = -1;
    if (!allowed || sequence !== action.current) return;
    append(all => [...all, { text, topic, discussedWake: wake?.consumedAt ?? null }]);
    if (editing.current === edit) {
      type("");
      box.current?.focus();
    }
  }

  function go(next: Panel, selector = "") {
    action.current++;
    if (!(agenda && mobile)) scroll.current[panel] = flow.current!.scrollTop;
    if (next === "decision" && selector) scroll.current.decision = 0;
    if (mobile) show(false);
    if (next !== "chat") remember(next);
    focus.current = selector;
    setPanel(next);
  }
  function toggle() {
    action.current++;
    if (!agenda) scroll.current[panel] = flow.current!.scrollTop;
    focus.current = agenda ? "#showSchedule" : "#closeSchedule";
    show(!agenda);
  }
  useLayoutEffect(() => {
    const node = flow.current;
    if (!node) return;
    node.scrollTop = scroll.current[panel];
    if (focus.current) {
      const target = document.querySelector<HTMLElement>(".sam " + focus.current);
      target?.focus({ preventScroll: focus.current !== "#closeSchedule" });
    }
    focus.current = "";
  }, [panel, agenda, unavailable]);
  useLayoutEffect(() => {
    if ((messages.length || planning) && flow.current) flow.current.scrollTop = flow.current.scrollHeight;
  }, [messages, planning, automation.reply, automation.failed, automation.pending, automation.status, automation.active]);

  useLayoutEffect(() => {
    if (model.question && chat && !agenda && flow.current) flow.current.scrollTop = flow.current.scrollHeight;
  }, [model.question, model.reply]);

  if (unavailable) return unavailable;
  return <div class="sam" onKeyDown={event => {
    if (agenda && event.key === "Escape" && !(event.target as Element).closest("dialog")) { event.stopPropagation(); toggle(); }
  }}>
    <div class="top">
      <strong>Sam · Simulation</strong>
      <nav aria-label="Assistant">
        <button aria-pressed={chat && !(agenda && mobile)} onClick={() => go("chat")}><Icon name="reply" />Chat</button>
        <InboxButton count={count} selected={!chat && !(agenda && mobile)}
          onClick={() => void (panel === "decision" && !(agenda && mobile) ? inspect("list", listFocus) : inspect(inbox))} />
        <button id="showSchedule" aria-expanded={agenda} aria-controls="schedule" onClick={toggle}><Icon name="clock" />Schedule</button>
      </nav>
    </div>
    <div class={agenda ? "workspace agenda" : "workspace"}>
      <section class="conversation">
        <div class="flow" ref={flow} tabIndex={0} aria-label={chat ? "Chat" : "Inbox"}>
          <div class={panel === "decision" ? "content focused-task" : "content"}>
            {withdrawn && panel !== "history" ? <div role="status">
              <h2 ref={notice} id="withdrawal" tabIndex={-1}>Advice withdrawn</h2>
              <p>{p.reason}</p>
            </div> : !withdrawn && changed && <p role="status">Details changed. Review the current suggestion in Inbox.</p>}
            {chat && <>
              {!closed && !wake && <div class="brief">
                <div class="byline"><Sun /><div><b>Sam</b><small>Thu, 17 Dec · 09:05 · Simulated day</small></div></div>
                <h1>{p.title}</h1>
                <p class="lead">{p.brief}</p>
                {receipt ? <Result receipt={receipt} /> :
                  <BriefLink count={count} label="Read the proposed reply" onClick={() => void inspect("decision", ".back")} />}
              </div>}
              {!data.automation && !data.reminder && <div class="monitor"><Icon name="activity" /><span><b>Simulated pull request watch</b><small>Next check · Today at 09:30</small></span></div>}
              <div role="log" aria-label="Conversation">{messages.map(({ text, topic: linked, discussedWake }, i) =>
                <div key={i} class="exchange">
                  <div class="question">{linked && <small>{linked.title}</small>}{text}</div>
                  <div class="answer"><Sun /><p>{linkedAnswer(data, linked, discussedWake)}</p></div>
                </div>)}</div>
              {managing && <Activity model={model} discuss={() => {
                attach(null);
                model.select(model.item);
                box.current?.focus();
              }} />}
              {planning && <AutomationResult {...automation} />}
            </>}
            {!closed && panel === "decision" && <Decision data={data} count={count} check={check} back={() => go("list", listFocus)}
              discuss={() => void inspect("chat", ".message-input input")} />}
            {(panel === "history" || panel === "list") && <>
              <h1>Inbox</h1>
              <div class="filters">
                <button aria-pressed={panel === "list"} onClick={() => go("list")}>Open · {count}</button>
                <button id="decisionHistory" aria-pressed={panel === "history"} onClick={() => go("history")}>History · {open ? 0 : 1}</button>
              </div>
              {panel === "history" ? (!open ? <article>
                <h2>{p.title}</h2>
                {status && <p>{status}</p>}
                {withdrawn && <p>Advice withdrawn. {p.reason}</p>}
                {receipt && <Result receipt={receipt} />}
              </article> : <p>No past suggestions.</p>) : <>
                {status && <p id="adviceStatus" role="status" tabIndex={-1}>{status}</p>}
                {count === 0 && !status && <p>No open suggestions.</p>}
                {count > 0 && <ul class="queue">
                  {open && <li><button onClick={() => void inspect("decision", ".back")}>
                    <Icon name="package" /><span><b>{p.title}</b><small>{p.summary}</small></span><Icon name="chevron-right" />
                  </button></li>}
                  {review.available && <li><button aria-label="Open review" aria-describedby="reviewSummary"
                    disabled={review.pending} onClick={() => void review.open()}>
                    <Icon name="git-branch" />
                    <span><b id="reviewSummary">Engineering · Feature awaiting review</b>
                      <small role="status">{review.pending ? "Checking review…" : "Open review"}</small></span>
                    <Icon name="chevron-right" />
                  </button></li>}
                </ul>}
                {data.handoff === true && review.choice && data.feedback && !review.pending && !unavailable && !(agenda && mobile) &&
                  <Handoff key={JSON.stringify([data.feedback.sessionId, review.choice])}
                    sessionId={data.feedback.sessionId} fail={failHandoff} choice={review.choice} check={check} action={action} />}
                {handoffFailed && <p role="alert">Couldn’t verify the dry run. Check the current Inbox.</p>}
                {review.failed && <p role="alert">Couldn’t verify the review. Check the current Inbox.</p>}
              </>}
            </>}
          </div>
        </div>
        {chat && <div class="composer">
          <form onSubmit={event => {
            event.preventDefault();
            void submit();
          }}>
            {canPlan && <div class="context">
              {planning && !automation.active && !automation.status && !automation.deciding && <b>Inactive</b>}
              <button type="button" disabled={automation.deciding} onClick={() => {
                if (planning) automation.cancel();
                else automation.start();
                box.current?.focus();
              }}>{planning ? automation.active || automation.status ? "Close planner" : "Cancel automation" : authoring ? "Plan automation" : "Manage reminder"}</button>
            </div>}
            {!topic && model.selected && <div class="context"><b>{model.item?.title}</b>
              <button type="button" aria-label="Clear reminder" onClick={() => { model.select(null); box.current?.focus(); }}><Icon name="x" /></button></div>}
            {topic && <div class="context"><Icon name="reply" /><b>{sameRevision(topic, p) ? topic.title : "Earlier revision"}</b>
              <button type="button" aria-label="Clear topic" onClick={() => { action.current++; attach(null); box.current?.focus(); }}><Icon name="x" /></button></div>}
            {(!planning || authoring) && <div class="message-input"><input ref={box} aria-label="Message Sam" placeholder={planning
              ? automation.reply?.kind === "preview" ? "Describe a change…" : automation.reply?.kind === "clarify" ? "Reply…" : "Describe an automation…"
              : "Message Sam…"} maxLength={managing ? messageLimit : 4096}
              value={message} readOnly={planning && automation.pending} onInput={event => {
                if (planning) automation.type(event.currentTarget.value);
                else { editing.current++; type(event.currentTarget.value); }
              }} />
              <button class="send" disabled={(managing && (model.pending || message.length > messageLimit)) || !message.trim() || (planning && automation.pending) || (!!topic && closed)} aria-label="Send message"><Icon name="arrow-up" /></button></div>}
          </form>
        </div>}
      </section>
      <Schedule model={model} data={data} close={toggle} />
    </div>
  </div>;
}

export function Assistant({ data, retry, initial, check }: Props) {
  const last = useRef<AssistantSimulation | null>(null);
  const valid = current(data ?? null);
  if (valid && data) last.current = data;
  const unavailable = <div class="sam"><div class="content" role="status">
    <strong>Sam · Simulation</strong>
    {data === undefined ? <p>Loading…</p> : <><p>Assistant unavailable.</p><button onClick={retry}>Retry</button></>}
  </div></div>;
  if (!last.current) return unavailable;
  return <Workspace key={last.current.feedback?.sessionId ?? "readonly"} data={last.current}
    initial={initial} check={check} unavailable={valid ? null : unavailable} />;
}
