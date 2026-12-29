import { h, type ComponentChildren } from "preact";
import { Lexer, marked, type MarkedToken, type Token } from "marked";

function sourceUrl(value: string) {
  try {
    const url = new URL(value);
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password ? url.href : undefined;
  } catch { return undefined; }
}

function inline(tokens: Token[]): ComponentChildren {
  return tokens.map(token => render(token as MarkedToken));
}

function render(token: MarkedToken): ComponentChildren {
  switch (token.type) {
    case "space": return null;
    case "text": return token.tokens ? inline(token.tokens) : token.text;
    case "escape": return token.text;
    case "paragraph": return <p>{inline(token.tokens)}</p>;
    case "heading": return h("h" + Math.min(6, token.depth + 1), null, inline(token.tokens));
    case "strong": return <strong>{inline(token.tokens)}</strong>;
    case "em": return <em>{inline(token.tokens)}</em>;
    case "del": return <del>{inline(token.tokens)}</del>;
    case "blockquote": return <blockquote>{inline(token.tokens)}</blockquote>;
    case "list": return token.ordered
      ? <ol start={typeof token.start === "number" ? token.start : 1}>{inline(token.items)}</ol>
      : <ul>{inline(token.items)}</ul>;
    case "list_item": return <li>{inline(token.tokens)}</li>;
    case "codespan": return <code>{token.text}</code>;
    case "code": return <pre tabIndex={0} role="region" aria-label="Code"><code>{token.text}</code></pre>;
    case "br": return <br />;
    case "hr": return <hr />;
    case "link": {
      const url = sourceUrl(token.href);
      return url ? <a href={url} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{inline(token.tokens)}</a>
        : inline(token.tokens);
    }
    case "image": return <span>{token.text || "Image"}</span>;
    case "html": return <span>{token.raw}</span>;
    case "table": return <div tabIndex={0} role="region" aria-label="Deliverable table" style={{ overflowX: "auto", maxWidth: "100%" }}>
      <table><thead><tr>{token.header.map(cell => <th scope="col">{inline(cell.tokens)}</th>)}</tr></thead>
        <tbody>{token.rows.map(row => <tr>{row.map(cell => <td>{inline(cell.tokens)}</td>)}</tr>)}</tbody></table>
    </div>;
    default: return token.raw;
  }
}

export function ArtifactDocument({ source }: { source: string }) {
  try { return <article class="artifact-document">{inline(Lexer.lex(source, { gfm: true }))}</article>; }
  catch { return <pre>{source}</pre>; }
}

function sources(source: string) {
  const links = new Set<string>();
  marked.walkTokens(Lexer.lex(source, { gfm: true }), token => {
    if (token.type === "link") {
      const url = sourceUrl(token.href);
      if (url) links.add(url);
    }
  });
  return links;
}

export function compareArtifacts(before: string, after: string) {
  const oldLines = before.split("\n");
  const newLines = after.split("\n");
  const difference = (left: string[], right: string[]) => {
    const remaining = new Map<string, number>();
    for (const line of right) remaining.set(line, (remaining.get(line) ?? 0) + 1);
    return left.filter(line => {
      const count = remaining.get(line) ?? 0;
      if (!count) return true;
      remaining.set(line, count - 1);
      return false;
    });
  };
  const oldSources = sources(before);
  const newSources = sources(after);
  return {
    added: difference(newLines, oldLines),
    removed: difference(oldLines, newLines),
    sources: {
      added: [...newSources].filter(url => !oldSources.has(url)),
      removed: [...oldSources].filter(url => !newSources.has(url))
    }
  };
}

export function tableCsv(rows: string[][]) {
  return rows.map(row => row.map(cell => {
    const first = Array.from(cell).find(char => char.trim() && (char.codePointAt(0) ?? 0) > 31);
    const safe = (first !== undefined && "=+@-".includes(first)) || ["\t", "\r", "\n"].includes(cell[0] ?? "") ? "'" + cell : cell;
    return '"' + safe.replace(/"/g, '""') + '"';
  }).join(",")).join("\r\n") + "\r\n";
}

export function artifactTables(source: string): string[][][] {
  const tables: string[][][] = [];
  marked.walkTokens(Lexer.lex(source, { gfm: true }), token => {
    if (token.type === "table") tables.push([token.header, ...token.rows].map(row => row.map((cell: { text: string }) => cell.text)));
  });
  return tables;
}

export function downloadArtifact(content: string, filename: string, type: string) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
