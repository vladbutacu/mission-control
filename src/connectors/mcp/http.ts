import { resolve4 } from "node:dns/promises";
import { request as httpsRequest, type Agent } from "node:https";
import { isIP } from "node:net";
import { once } from "node:events";

export type Rpc = {
  request(method: string, params: object, signal?: AbortSignal): Promise<unknown>;
  close(): void;
};
export type Open = (endpoint: string, credential?: string) => Promise<Rpc>;

export function pinnedLookup(address: string) {
  return (_host: string, lookupOptions: unknown, callback: (...args: unknown[]) => void) => {
    if (lookupOptions && typeof lookupOptions === "object" && "all" in lookupOptions && lookupOptions.all)
      callback(null, [{ address, family: 4 }]);
    else callback(null, address, 4);
  };
}

export function endpointUrl(value: string, allowPort = false) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
      url.port && url.port !== "443" && !allowPort || isIP(url.hostname.replace(/^\[|\]$/g, "")) ||
      !url.hostname.includes(".") || url.hostname.endsWith(".localhost")) throw Error("Invalid endpoint");
  return url;
}

function publicAddress(address: string) {
  const parts = address.split(".").map(Number);
  const [a, b, c] = parts;
  return parts.length === 4 && parts.every(n => Number.isInteger(n) && n >= 0 && n <= 255) &&
    a !== 0 && a !== 10 && a !== 127 && a! < 224 && !(a === 169 && b === 254) &&
    !(a === 172 && b! >= 16 && b! <= 31) && !(a === 192 && (b === 168 || b === 0 || b === 2)) &&
    !(a === 100 && b! >= 64 && b! <= 127) && !(a === 198 && (b === 18 || b === 19 || b === 51)) &&
    !(a === 203 && b === 0 && c === 113);
}

// Streamable HTTP JSON responses only. Every request resolves and pins a public address.
export function createHttpOpen({ resolve = resolve4, allowAddress = publicAddress, agent, timeoutMs, allowPort }: {
  resolve?: (hostname: string) => Promise<string[]>;
  allowAddress?: (address: string) => boolean;
  agent?: Agent;
  timeoutMs?: number;
  allowPort?: boolean;
} = {}): Open {
  return async (endpoint, credential) => {
  const url = endpointUrl(endpoint, allowPort);
  if (credential && !/^[\x21-\x7e]{1,2048}$/.test(credential)) throw Error("Invalid credential");
  let session: string | undefined;
  let id = 0;
  let closed = false;
  return {
    async request(method, params, signal) {
      if (closed) throw Error("Closed");
      const stop = AbortSignal.any([AbortSignal.timeout(timeoutMs ?? 8000), ...(signal ? [signal] : [])]);
      stop.throwIfAborted();
      const addresses = await Promise.race([
        resolve(url.hostname),
        once(stop, "abort").then(() => { throw Error("Request timed out"); }),
      ]);
      if (!addresses.length || !addresses.every(allowAddress)) throw Error("Endpoint is not public");
      const address = addresses[0]!;
      const notification = method === "notifications/initialized";
      const requestId = ++id;
      const body = JSON.stringify({ jsonrpc: "2.0", ...(!notification && { id: requestId }), method, params });
      return await new Promise((resolve, reject) => {
        const req = httpsRequest(url, {
          method: "POST", signal: stop, ...(agent && { agent }),
          lookup: pinnedLookup(address) as never,
          headers: { "content-type": "application/json", accept: "application/json",
            ...(credential && { authorization: "Bearer " + credential }),
            ...(session && { "mcp-session-id": session }), "mcp-protocol-version": "2025-06-18" },
        }, res => {
          const status = res.statusCode ?? 0;
          const next = res.headers["mcp-session-id"];
          if (next && (typeof next !== "string" || !/^[\x21-\x7e]{1,128}$/.test(next) || session && next !== session)) {
            res.destroy(); reject(Error("Invalid session")); return;
          }
          if (next) session = next;
          if (notification && status === 202) { res.resume(); resolve(null); return; }
          if (status !== 200 || !res.headers["content-type"]?.toLowerCase().startsWith("application/json")) {
            res.destroy(); reject(Error("Unsupported response")); return;
          }
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > 128 * 1024) { res.destroy(); reject(Error("Response too large")); }
            else chunks.push(chunk);
          });
          res.on("error", reject);
          res.on("end", () => {
            try {
              const reply = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
              if (notification || reply.jsonrpc !== "2.0" || reply.id !== requestId ||
                  !reply.result || Object.keys(reply).length !== 3) throw Error("Invalid response");
              resolve(reply.result);
            } catch { reject(Error("Invalid response")); }
          });
        });
        req.on("error", reject);
        req.end(body);
      });
    },
    close() { closed = true; session = undefined; },
  };
};
}

export const openHttp = createHttpOpen();
