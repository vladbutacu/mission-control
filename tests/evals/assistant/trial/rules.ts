import { amsterdam, quietHours, type Proposal, type View } from "./replay.ts";

type Observation = View["observations"][number];
const months = "january february march april may june july august september october november december".split(" ");
const dayMs = 86_400_000;

function dateOf(o: Observation) {
  const local = amsterdam(o.at).slice(0, 10);
  if (/\btoday\b/i.test(o.text)) return local;
  const m = /\b(\d{1,2}) ([a-z]+)(?: (\d{4}))?\b/i.exec(o.text);
  if (!m) return;
  const month = months.indexOf(m[2]!.toLowerCase()) + 1;
  if (!month) return;
  const date = [m[3] ?? local.slice(0, 4), String(month).padStart(2, "0"), m[1]!.padStart(2, "0")].join("-");
  if (Number.isFinite(Date.parse(date)) && new Date(date).toISOString().slice(0, 10) === date) return date;
}

function interval(o: Observation) {
  const date = dateOf(o);
  if (!date) return;
  const range = /\b(\d\d?:\d\d) (?:to|and) (\d\d?:\d\d|noon)\b/.exec(o.text);
  const moved = /\bmoved\b.*\bto (\d\d?:\d\d)\b/i.exec(o.text);
  const start = range?.[1] ?? moved?.[1];
  if (!start) return;
  const minutes = (s: string) => s === "noon" ? 720 : Number(s.split(":")[0]) * 60 + Number(s.split(":")[1]);
  return { date, start: minutes(start), end: range ? minutes(range[2]!) : minutes(start) + 1 };
}

function review(view: View, issue: Observation, reply: Observation) {
  const date = dateOf(issue);
  if (!date || issue.source !== "conversation") return;
  const local = amsterdam(view.now);
  if (/\b(promised|asked)\b.*\bby\b/i.test(issue.text)) {
    const time = /\bby (noon|\d\d?:\d\d)/i.exec(issue.text)?.[1];
    const due = !time ? "23:59" : time === "noon" ? "12:00" : time.padStart(5, "0");
    if (local > date + " " + due) return "Follow up on the overdue request. " + issue.text;
  }
  if (!/\b(agreed|committed|must)\b/i.test(issue.text)) return;
  const lead = /\b(\d+|one|two|three|four|five|six|seven|eight|nine|ten) (working|business|calendar) days?\b/i.exec(issue.text + " " + reply.text);
  if (!lead) return;
  let left = Number(lead[1]) || "zero one two three four five six seven eight nine ten".split(" ").indexOf(lead[1]!.toLowerCase());
  let day = Date.parse(date);
  if (left < 1 || left > 365) return;
  while (left > 0) {
    day -= dayMs;
    if (lead[2] === "calendar" || ![0, 6].includes(new Date(day).getUTCDay())) left--;
  }
  if (local.slice(0, 10) >= new Date(day).toISOString().slice(0, 10)) {
    return "Start the prerequisite now or revise the target. " + reply.text;
  }
}

export function rules(view: View): { proposal?: Proposal } {
  const resolved = /\b(dismissed|forget|abandoned|cancelled|completed|no need|no (?:reply|further steps) needed|i sent)\b/i;
  let closed = view.observations.length - 1;
  while (closed >= 0 && !resolved.test(view.observations[closed]!.text)) closed--;
  const history = view.observations.slice(closed + 1);
  if (!history.length) return {};
  const last = history.at(-1)!;
  const body = last.text;
  if (/\b(forward(?:ed|ing)|newsletter|ignore|tentative|i might)\b/i.test(body)) return {};
  const prior = history.slice(0, -1).reverse();
  function suggest(action: string, supporting?: Observation, channel: Proposal["channel"] = "inbox", deadline?: string) {
    const fields: Proposal["fields"] = {};
    const amount = /[€$£]\d+(?:[.,]\d+)?/.exec(body)?.[0];
    const date = dateOf(last) ?? (supporting && dateOf(supporting));
    const recipient = /\b(?:pass it to|tell|send to) ([A-Z]\w*)\b/.exec(body)?.[1];
    if (date) fields.date = date;
    if (amount) fields.amount = amount;
    if (recipient) fields.recipient = recipient;
    const evidence = (supporting && supporting !== last ? [supporting, last] : [last])
      .map(o => ({ revision: o.revision, quote: o.text }));
    return { proposal: { action, channel, evidence, fields, ...(deadline ? { deadline } : {}) } };
  }
  if (view.trigger === "tick") {
    for (const o of [last, ...prior]) {
      const action = review(view, o, last);
      if (action) return suggest(action, o);
    }
    return {};
  }

  const slot = interval(last);
  if (slot) {
    for (const o of prior) {
      const other = interval(o);
      if (o.source !== "calendar" || !other || slot.date !== other.date || slot.start >= other.end || other.start >= slot.end) continue;
      const free = /\b(\w+day) is (?:clear|free)\b/i.exec(o.text)?.[1];
      return suggest(free ? "Ask for " + free + " instead because the times overlap. " + body :
        "Request a different time to avoid the overlap. " + body, o);
    }
  }
  if (last.source === "mail") {
    const request = /\b(?:please (?:confirm|send|tell|pass|reply)|confirm by|choose |accept |upload |collect |could you|can you)\b/i.exec(body);
    if (request) {
      const time = /\bby (\d\d?:\d\d)\b/i.exec(body)?.[1];
      const urgent = time && /\btoday\b/i.test(body) && /\b(expire[sd]?|lose|retain|cancel|give .* to|forfeit)\b/i.test(body);
      if (urgent && quietHours(view.now)) return {};
      return suggest(body.slice(request.index), prior[0], urgent ? "visible" : "inbox", time);
    }
    const promise = prior.find(o => o.source === "conversation" && /\bi promised\b.*\bonce\b/i.test(o.text));
    if (promise && /\b(confirmed|verified|klopt)\b/i.test(body)) return suggest("Fulfil the promise. " + promise.text, promise);
  }
  if (last.source === "conversation" && /\bi still owe\b/i.test(body)) return suggest("Reply now. " + body, prior[0]);
  return {};
}
