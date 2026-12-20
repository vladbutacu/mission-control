import { useLayoutEffect, useRef, useState } from "preact/hooks";
import type { ViewerItem, ViewerSnapshot } from "../../../../assistant/service/protocol.ts";
import type { PersonalProfile } from "../../../../assistant/personal/contract.ts";
import type { ReportNotice } from "./session.js";

function visible() {
  return document.visibilityState === "visible" && document.hasFocus() && !document.querySelector("dialog[open]");
}

function frame() {
  return new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
}

function onScreen(link: HTMLButtonElement) {
  const { top, bottom, left, right, width, height } = link.getBoundingClientRect();
  const viewport = window.visualViewport;
  const x = viewport?.offsetLeft ?? 0;
  const y = viewport?.offsetTop ?? 0;
  if (!link.checkVisibility() || width <= 0 || height <= 0 || left < x || top < y ||
      right > x + (viewport?.width ?? window.innerWidth) || bottom > y + (viewport?.height ?? window.innerHeight)) return false;
  return link.contains(document.elementFromPoint(left + width / 2, top + height / 2));
}

type Props = {
  snapshot: ViewerSnapshot; report: ReportNotice; open: (item: ViewerItem) => void;
};

export function NoticeLink({ snapshot, report, open }: Props) {
  const active = snapshot.notices?.filter(n => !n.historyOnly && snapshot.items.some(item =>
    item.followUp?.kind === "reminder" && item.id === n.id && item.revision === n.revision));
  return <DeliveryLink active={active} report={report} open={id => {
    const item = snapshot.items.find(row => row.followUp && row.id === id);
    if (item) open(item);
  }} />;
}

export function PersonalNotice({ profile, report, open }: { profile: PersonalProfile; report: ReportNotice; open: (id: string) => void }) {
  return <>{profile.notices?.map(notice =>
    <DeliveryLink key={notice.ref} active={[notice]} report={report} open={open} />)}</>;
}

function DeliveryLink({ active, report, open }: {
  active: ViewerSnapshot["notices"]; report: ReportNotice; open: (id: string) => void;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const [held, hold] = useState("");
  const [displayed, display] = useState("");
  const [receipt, record] = useState("");
  const previous = active?.find(n => held === n.ref && ["queued","attempted","received","presented"].includes(n.state));
  const queued = active?.filter(n => n.state === "queued").sort((a, b) => a.until - b.until)[0];
  const notice = previous && previous.state !== "presented" ? previous : queued ?? previous;
  const ref = notice?.ref;
  const item = notice?.id;
  const opening = useRef("");

  useLayoutEffect(() => {
    if (!ref) return;
    let live = true;
    let started = false;
    let timeout: ReturnType<typeof setTimeout>;
    let limit = Infinity;
    function hide() {
      if (!live) return;
      live = false;
      clearTimeout(timeout);
      display("");
      record("");
      hold("");
    }
    function valid() {
      return live && visible() && performance.now() < limit;
    }
    async function present(key: string) {
      started = true;
      hold(key);
      try {
        for (const step of ["attempt", "receive", "present"] as const) {
          if (!valid()) return hide();
          const start = performance.now();
          const { validFor } = await report(key, step);
          if (!valid() || !Number.isSafeInteger(validFor) || validFor <= 0) return hide();
          limit = start + validFor;
          if (!valid()) return hide();
          clearTimeout(timeout);
          timeout = setTimeout(hide, Math.min(2147483647, limit - performance.now()));
          if (step === "receive") {
            display(key);
            await frame();
            await frame();
            const link = button.current;
            if (!valid() || !link || !onScreen(link)) return hide();
          }
        }
        record(key);
      } catch {
        hide();
      }
    }
    function check() {
      if (!live) return;
      if (started && !visible()) hide();
      else if (!started && ref && visible()) void present(ref);
    }
    const observer = new MutationObserver(check);
    observer.observe(document.body, { attributes: true, attributeFilter: ["open"], subtree: true });
    window.addEventListener("focus", check);
    window.addEventListener("blur", check);
    document.addEventListener("visibilitychange", check);
    check();
    return () => {
      live = false;
      clearTimeout(timeout);
      observer.disconnect();
      window.removeEventListener("focus", check);
      window.removeEventListener("blur", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, [ref, report]);

  if (!ref || displayed !== ref || !item) return null;
  async function acknowledge(event: MouseEvent) {
    if (!event.isTrusted || !ref || ref !== receipt || !visible() || !item || opening.current === ref) return;
    opening.current = ref;
    try {
      await report(ref, "acknowledge");
      if (opening.current === ref && visible()) open(item);
    } catch { /* An obsolete link cannot select a different item. */ }
    finally {
      if (opening.current === ref) opening.current = "";
      display(value => value === ref ? "" : value);
      hold(value => value === ref ? "" : value);
    }
  }
  return <button key={ref} class="notice-link" type="button" ref={button} aria-live="polite" aria-disabled={receipt !== ref}
    onClick={event => void acknowledge(event)}>Assistant has an update</button>;
}
