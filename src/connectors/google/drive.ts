import { requireGoogle, string } from "./reads.ts";

export type DriveFile = {
  id: string;
  title: string;
  mimeType: string;
  modifiedTime: string;
  version?: string;
  revisionId?: string;
  webViewLink: string;
};

export type DriveFetch = (url: URL, signal: AbortSignal) => Promise<Response>;

const documentMime = "application/vnd.google-apps.document";
const maxDocumentBytes = 64 * 1024;

function bounded(value: string, maximum: number) {
  return value.slice(0, maximum);
}

export function parseDriveFile(value: unknown): DriveFile {
  requireGoogle(typeof value === "object" && value !== null && !Array.isArray(value));
  const row = value as Record<string, unknown>;
  const id = string(row["id"]);
  const title = bounded(string(row["name"]), 240);
  const mimeType = string(row["mimeType"]);
  const modifiedTime = string(row["modifiedTime"]);
  requireGoogle(/^[a-zA-Z0-9_-]{1,256}$/.test(id) && Number.isFinite(Date.parse(modifiedTime)));
  const link = new URL(string(row["webViewLink"]));
  requireGoogle((link.hostname === "docs.google.com" || link.hostname === "drive.google.com") &&
    link.protocol === "https:" && link.pathname.includes(encodeURIComponent(id)));
  return {
    id,
    title,
    mimeType,
    modifiedTime,
    webViewLink: link.href,
    ...(typeof row["version"] === "string" && { version: row["version"] }),
    ...(typeof row["headRevisionId"] === "string" && { revisionId: row["headRevisionId"] }),
  };
}

export async function readDriveDocument(file: DriveFile, get: DriveFetch, signal: AbortSignal,
  maximum = maxDocumentBytes) {
  requireGoogle(file.mimeType === documentMime);
  requireGoogle(Number.isSafeInteger(maximum) && maximum > 0 && maximum <= maxDocumentBytes);
  const url = new URL(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.id)}/export`);
  url.searchParams.set("mimeType", "text/plain");
  const response = await get(url, signal);
  requireGoogle(response.ok && response.headers.get("content-type")?.toLowerCase().includes("text/plain"));
  if (!response.body) return { text: "", partial: false };
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  let bytes = 0;
  let partial = false;
  try {
    while (true) {
      signal.throwIfAborted();
      const next = await reader.read();
      if (next.done) break;
      const remaining = maximum - bytes;
      if (next.value.byteLength > remaining) {
        text += decoder.decode(next.value.subarray(0, remaining), { stream: true });
        partial = true;
        await reader.cancel();
        break;
      }
      bytes += next.value.byteLength;
      text += decoder.decode(next.value, { stream: true });
    }
    if (!partial) text += decoder.decode();
    signal.throwIfAborted();
    return { text: text.trim(), partial };
  } finally {
    reader.releaseLock();
  }
}

export function supportsDriveFile(file: DriveFile) {
  return file.mimeType === documentMime;
}
