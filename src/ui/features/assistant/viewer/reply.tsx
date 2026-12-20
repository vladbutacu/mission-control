import type { ActivitySurface } from "../../../../shared/assistant-visual.ts";
import { ActivityVisual } from "./activity-visual.js";
import { Lexer, marked, type MarkedToken, type Token } from "marked";
import { h, type ComponentChildren } from "preact";
import { useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import "./reply.css";

function destination(href: string) {
  if (!/^https?:\/\//i.test(href) || !URL.canParse(href)) return;
  const url = new URL(href);
  if (!url.username && !url.password) return url;
}

function link(token: Extract<MarkedToken, { type: "link" }>) {
  const url = destination(token.href);
  if (!url) return token.raw;
  return <a href={url.href} target="_top" rel="noopener noreferrer" referrerPolicy="no-referrer">
    {content(token.tokens)}{!token.autolink && <bdi> ↗ {url.host}</bdi>}
  </a>;
}

function content(tokens: Token[]): ComponentChildren {
  return tokens.map(token => renderToken(token as MarkedToken));
}

function renderToken(token: MarkedToken): ComponentChildren {
  switch (token.type) {
    case "space": return null;
    case "def": return <p>{token.raw}</p>;
    case "text": return token.tokens ? content(token.tokens) : token.text;
    case "escape": return token.text;
    case "br": return <br />;
    case "hr": return <hr />;
    case "paragraph": return <p>{content(token.tokens)}</p>;
    case "heading": return h("h" + Math.min(6, token.depth + 1), null, content(token.tokens));
    case "strong": return <strong>{content(token.tokens)}</strong>;
    case "em": return <em>{content(token.tokens)}</em>;
    case "del": return <del>{content(token.tokens)}</del>;
    case "blockquote": return <blockquote>{content(token.tokens)}</blockquote>;
    case "list": return token.ordered
      ? <ol start={typeof token.start === "number" ? token.start : 1}>{content(token.items)}</ol>
      : <ul>{content(token.items)}</ul>;
    case "list_item": return <li>{content(token.tokens)}</li>;
    case "link": return link(token);
    case "html": return token.block ? <pre tabIndex={0} role="region" aria-label="Markup">{token.raw}</pre> : token.raw;
    case "codespan": return <code>{token.text}</code>;
    case "code": return <pre tabIndex={0} role="region" aria-label="Code"><code>{token.text}</code></pre>;
    case "table": return <div class="reply-table" tabIndex={0} role="region" aria-label="Table">
      <table>
        <thead><tr>{token.header.map(cell => <th scope="col">{content(cell.tokens)}</th>)}</tr></thead>
        <tbody>{token.rows.map(row => <tr>{row.map(cell => <td>{content(cell.tokens)}</td>)}</tr>)}</tbody>
      </table>
    </div>;
    default: return token.raw;
  }
}

function formatted(source: string) {
  try {
    const tokens = Lexer.lex(source, { gfm: true, breaks: false });
    if (!Object.keys(tokens.links).length) return content(tokens);
    // A standalone label such as “[status]: pending” is also legal Markdown link syntax.
    const references = new Set<string>();
    marked.walkTokens(tokens, token => {
      if (token.type !== "link" || !token.raw.endsWith("]") || !destination(token.href)) return;
      const label = token.raw.slice(token.raw.lastIndexOf("[") + 1, -1) || token.text;
      references.add(label.replace(/\s+/gu, " ").toLowerCase());
    });
    return content(tokens.filter(token => token.type !== "def" || !references.has(token.tag)));
  } catch {
    return <p>{source}</p>;
  }
}

export function Reply({ source, children, visual }: { source: string; visual?: ActivitySurface | undefined; children: ComponentChildren }) {
  const body = useMemo(() => formatted(source), [source]);
  const [status, set] = useState<"idle" | "copied" | "manual">("idle");
  const field = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    if (status === "manual") {
      field.current?.focus();
      field.current?.select();
    }
    if (status === "copied") {
      const timer = setTimeout(() => set("idle"), 2000);
      return () => clearTimeout(timer);
    }
  }, [status]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(source);
      set("copied");
    } catch {
      set("manual");
    }
  }
  return <div class="reply">
    <div class="reply-body">{body}</div>
    {visual && <ActivityVisual visual={visual} />}
    <div class="reply-tools">
      {children}
      <button type="button" aria-label="Copy reply" onClick={() => void copy()}>
        <span role="status">{status === "copied" ? "Copied" : "Copy"}</span>
      </button>
    </div>
    {status === "manual" && <textarea ref={field} aria-label="Original reply" readOnly value={source}
      onFocus={event => event.currentTarget.select()} onBlur={() => set("idle")} />}
  </div>;
}
