export const topicInstruction = [
  "If the conversation has a clear subject, add a final line after your answer: <chat-title>short topic</chat-title>.",
  "Write a concise English title that identifies the user's goal across the conversation. Avoid greetings, direct quotations, private identifiers and details from tool results.",
  "Omit the line for small talk or when there is no clear topic. Never return only a title.",
].join(" ");

export function splitTitle(raw: string) {
  const match = /\r?\n[ \t]*<chat-title>([^\r\n]*)<\/chat-title>\s*$/u.exec(raw);
  if (!match) return { answer: raw };
  const answer = raw.slice(0, match.index).trimEnd();
  if (!answer) return { answer: raw };
  const title = match[1]!.trim();
  if (!title || title.length > 120 || /[<>\p{Cc}]/u.test(title)) return { answer };
  return { answer, title };
}
