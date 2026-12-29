import { SlackInbox } from "./slack-inbox.js";
import type { SlackInput, SlackResponse } from "../../../../shared/assistant-slack.ts";
import { TicketOriginLinks } from "./ticket-panel.js";
import type { TicketControl } from "../../../../shared/assistant-tickets.ts";
import { useState } from "preact/hooks";
import type { PersonalAction, PersonalAdvice, PersonalProfile } from "../../../../assistant/personal/contract.ts";

const status = {
  current: "",
  checking: "Checking sources…",
  delayed: "Source checks are delayed.",
  gap: "Some updates may be missing.",
  "review-failed": "Sam couldn’t review the latest updates.",
};

type Props = {
  open?: (() => void) | undefined;
  slack?: ((input: SlackInput) => Promise<SlackResponse>) | undefined;
  profile: PersonalProfile;
  visible: boolean;
  discussions: Set<string>;
  act: PersonalAction | undefined;
  discuss: (ref: string) => void;
  ticket?: ((ref: string, excerpt: string) => void) | undefined;
  ticketControl?: TicketControl | undefined;
};

export function PersonalInbox({ open: openPage, slack, profile, visible, act, discuss, discussions, ticket, ticketControl }: Props) {
  const [selected, select] = useState<string | null>(null);
  const [busy, wait] = useState(false);
  const [failed, fail] = useState<string | null>(null);
  const items = profile.inbox ?? [];
  const refs = new Set(profile.briefing?.refs);
  const briefing = items.filter(item => refs.has(item.ref));
  const others = items.filter(item => !refs.has(item.ref));
  const message = profile.monitoring && status[profile.monitoring];
  const date = new Intl.DateTimeFormat(undefined, {
    timeZone: profile.timeZone, dateStyle: "medium", timeStyle: "short",
  });
  const day = new Intl.DateTimeFormat("en-GB", { timeZone: profile.timeZone });
  const clock = new Intl.DateTimeFormat("en-GB", { timeZone: profile.timeZone, hour: "2-digit", minute: "2-digit" });
  async function dismiss(ref: string) {
    if (!act || busy) return;
    wait(true);
    fail(null);
    try {
      await act("dismiss", ref);
    } catch {
      fail(ref);
    } finally {
      wait(false);
    }
  }
  return <div class="flow" hidden={!visible}><div class="content personal-inbox">
    <h1>{openPage ? <button onClick={openPage}>Inbox <span aria-hidden="true">›</span></button> : "Inbox"}</h1>
    {message && <p role="status">{message}</p>}
    {profile.previousGap && profile.monitoring !== "gap" && <p>Some earlier updates may be missing.</p>}
    {visible && !openPage && profile.slack && slack && <SlackInbox settings={profile.slack} command={slack} />}
    {openPage && !!profile.slack?.mentions.length && <button onClick={openPage}>Slack mentions · {profile.slack.mentions.length}</button>}
    {!message && !items.length && !profile.slack?.mentions.length && <p>No open items</p>}
    {briefing.length > 0 && profile.briefing &&
      <h2>Morning briefing <small>{date.format(profile.briefing.at)}</small></h2>}
    {[...briefing, ...others].map(({ ref, title, detail, source, at }, index) => {
      const open = openPage && selected === null ? index === 0 : selected === ref;
      return <div key={ref}>
        {briefing.length > 0 && index === briefing.length && <h2>Other items</h2>}
        <article>
          <button class="advice-row" aria-expanded={open} onClick={() => select(open ? "" : ref)}>
            <b>{title}</b>
            {openPage ? <small title={source.provider}>{day.format(at) === day.format() ? clock.format(at) : date.format(at)}</small> : <small>{source.provider} · Reviewed {date.format(at)}{discussions.has(ref) && " · Discussion"}</small>}
          </button>
          {open && <div>
            {openPage ? <p>{detail}</p> : <AdviceDetails detail={detail} source={source} />}
            <div class="buttons">
              <button onClick={() => discuss(ref)}>{discussions.has(ref) ? (openPage ? "Continue discussion" : "Resume discussion") : "Discuss"}</button>
              {ticket && <button onClick={() => ticket(ref, detail.slice(0, 4000))}>Draft ticket from summary</button>}
              {act && <button disabled={busy} onClick={() => void dismiss(ref)}>Dismiss</button>}
            </div>
            {ticketControl && <TicketOriginLinks control={ticketControl} inboxRef={ref} />}
            {failed === ref && <small role="alert">Couldn’t dismiss this item. Try again.</small>}
          </div>}
        </article>
      </div>;
    })}
  </div></div>;
}

function AdviceDetails({ detail, source }: Pick<PersonalAdvice, "detail" | "source">) {
  return <>
    <p>{detail}</p>
    <details>
      <summary>Source · {source.account}</summary>
      {source.calendar && <small>{source.calendar}</small>}
      {source.when && <small>{source.when}</small>}
      {source.summary && <p>{source.summary}</p>}
    </details>
  </>;
}

export function DiscussionHeader({ item, back }: { item: PersonalAdvice | undefined; back: () => void }) {
  return <article class="discussion-header personal-inbox">
    <button class="check-link" onClick={back}>Back to Inbox</button>
    <h1>{item?.title ?? "Past discussion"}</h1>
    {item && <>
      <small>Original suggestion · {item.source.provider}</small>
      <AdviceDetails {...item} />
    </>}
  </article>;
}
