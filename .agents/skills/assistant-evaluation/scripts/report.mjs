function text(value) {
  const raw = typeof value === "string" ? value : JSON.stringify(value ?? null, null, 2);
  return raw.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function argumentText(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function readableInput(input) {
  if (!Array.isArray(input)) return input;
  return input.map((item) => {
    if (item?.type === "function_call_output") return { ...item, output: argumentText(item.output) };
    if (item?.type === "function_call") return { ...item, arguments: argumentText(item.arguments) };
    if (!Array.isArray(item?.content)) return item;
    return {
      ...item,
      content: item.content.map((part) =>
        part?.type === "input_text" ? { ...part, text: argumentText(part.text) } : part,
      ),
    };
  });
}

function panel(label, value) {
  return `<details><summary>${label}</summary><pre tabindex="0">${text(value)}</pre></details>`;
}

function metrics(exchanges) {
  const sum = (field) => exchanges.reduce((total, item) => total + item[field], 0);
  return `<dl>
    <div><dt>Visible calls</dt><dd>${exchanges.length}</dd></div>
    <div><dt>Input tokens</dt><dd>${text(sum("input"))}</dd></div>
    <div><dt>Output tokens</dt><dd>${text(sum("output"))}</dd></div>
    <div><dt>Model time (ms)</dt><dd>${text(sum("elapsed"))}</dd></div>
  </dl>`;
}

function exchange(item, index) {
  const { instructions, input, tools, ...params } = JSON.parse(item.body);
  const { call } = item;
  return `<details class="exchange">
    <summary>Call ${index + 1} · ${text(call.name)}</summary>
    <div class="record">
      <small>Call ID · ${text(call.call_id)}</small>
      ${metrics([item])}
      ${panel("Instructions", instructions ?? "None supplied")}
      ${panel("Request parameters", params)}
      ${panel("Sources and tool outputs", readableInput(input ?? []))}
      ${panel("Available tools", tools ?? [])}
      ${panel("Returned arguments", argumentText(call.arguments))}
      ${panel("Original request body", item.body)}
      ${panel("Request and response hashes", { requestHash: item.requestHash, responseHash: item.responseHash })}
    </div>
  </details>`;
}

function tick({ now, trigger, decision, exchanges, error }, index) {
  const status = error ? "Failed" : (decision?.outcome ?? (exchanges.length ? "No decision" : "Skipped"));
  return `<article>
    <small>Step ${index + 1} · ${text(now)} · ${text(trigger)}</small>
    <h3>${text(status)}${decision?.channel ? " · " + text(decision.channel) : ""}</h3>
    ${error ? `<p class="error">${text(error)}</p>` : ""}
    ${decision ? `<p>${text(decision.note ?? "")}</p>${panel("Decision evidence", decision.evidence ?? [])}` : ""}
    ${exchanges.map(exchange).join("")}
  </article>`;
}

const styles = `
* { box-sizing: border-box }
body { margin: 0; background: #f5f6f3; color: #172f30; font: 1rem/1.55 system-ui, sans-serif; overflow-wrap: anywhere }
main { width: min(96%, 60rem); margin: auto; padding: 2rem .65rem 4rem }
header { background: #123737; color: white; border-radius: 1rem; padding: clamp(1rem, 4vw, 2rem) }
small, dt { font-size: .86rem; font-weight: 550; color: #506569 }
header summary { color: white }
header small, header dt { color: #b6e4d7 }
h1, h3, p { margin: .35rem 0 }
h1 { font-size: clamp(1.65rem, 5vw, 2.6rem); line-height: 1.2 }
h2 { margin: 2rem 0 .6rem; font-size: 1.25rem }
dl { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: .75rem; margin: 1rem 0 0; padding: 1rem 0 0; border-top: 1px solid #799694 }
dd { margin: 0; font-size: 1.35rem; font-weight: 650; font-variant-numeric: tabular-nums }
article, .review { margin-top: .9rem; padding: clamp(.85rem, 3vw, 1.5rem); background: white; border: 1px solid #d5deda; border-radius: .75rem }
p { white-space: pre-wrap }
.error { color: #a42a16 }
details { border-top: 1px solid #d5deda; margin-top: .65rem }
summary { color: #006456; cursor: pointer; font-weight: 600; padding: .8rem 0 .4rem }
summary:hover { text-decoration: underline }
:focus-visible { outline: 3px solid #1864bd; outline-offset: 2px }
.record { padding-left: .9rem; border-left: 3px solid #aad7ce }
pre { white-space: pre-wrap; max-height: 55vh; overflow: auto; background: #f1f5f4; padding: .85rem; font: .9rem/1.55 ui-monospace, monospace }
@media (max-width: 42rem) { dl { grid-template-columns: repeat(2, minmax(0, 1fr)) } }
`;

export function renderReport({ id, strategy, pin, attempts, review, offset = 0 }) {
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Assistant evaluation · ${text(id)}</title>
<style>${styles}</style></head>
<body><main>
<header>
  <small>Assistant evaluation · Synthetic data</small>
  <h1>${text(id)}</h1>
  <p>Strategy · ${text(strategy)}</p>
  ${panel("Program fingerprint", pin)}
  ${metrics(attempts.flatMap((attempt) => attempt.exchanges))}
</header>
${review ? `<div class="review">${panel("Independent review", review)}</div>` : ""}
<h2>Timeline (${attempts.length})</h2>
<p>Totals cover visible calls only. Raw responses are not recorded.</p>
${attempts.map((a, i) => tick(a, i + offset)).join("") || "<p>No ticks recorded.</p>"}
</main></body></html>`;
}
