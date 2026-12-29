export interface RequestText {
  body: string;
  author?: string | undefined;
  edited?: boolean;
  editor?: string | undefined;
}

export function hasMention(body: string): boolean {
  const plain = body.replace(/<!--[^]*?(?:-->|$)|```[^]*?(?:```|$)|~~~[^]*?(?:~~~|$)|<blockquote\b[^]*?(?:<\/blockquote>|$)/gi, " ");
  let quoted = false;
  return plain.split(/\r?\n/).some(line => {
    if (!line.trim()) quoted = false;
    if (/^\s*>/.test(line)) quoted = true;
    if (quoted || /^ {4}|^\t/.test(line)) return false;
    const visible = line.replace(/`[^`]*(?:`|$)|"[^"]*(?:"|$)|“[^”]*(?:”|$)|‘[^’]*(?:’|$)|'[^']*'/g, " ");
    return /(?:^|[\s(])@mc(?=$|[\s,;:!?)]|\.(?:\s|$))/i.test(visible);
  });
}

export function trustedText(text: RequestText, trusted: readonly string[]) {
  return !!text.author && trusted.includes(text.author) && (!text.edited || text.editor === text.author) &&
    typeof text.body === "string" && hasMention(text.body);
}

export function hasMcLabel(labels: string[]) {
  return labels.some(label => /^mc$/i.test(label));
}

export interface AutomationSignal {
  text?: string;
  kind: "MC label" | "@mc description" | "@mc comment";
  id: string;
  author?: string | undefined;
}
