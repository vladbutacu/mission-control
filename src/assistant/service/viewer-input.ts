import type { IncomingMessage } from "node:http";
import { requireValid } from "../../memory/engine.ts";

// The viewer caps each route's Content-Length and refuses transfer encodings before reading the body.
export async function viewerInput(req: IncomingMessage) {
  requireValid(req.headersDistinct["content-type"]?.length === 1 && req.headers["content-type"] === "application/json");
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
}
