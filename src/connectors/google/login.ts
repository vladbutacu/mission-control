import { once } from "node:events";
import { createServer } from "node:http";
import type { GoogleScopes } from "./reads.ts";
import { beginGoogle, type GoogleClient, type GoogleGrant } from "./oauth.ts";

export async function startLogin(client: GoogleClient, access: GoogleScopes, complete: (grant?: GoogleGrant) => Promise<void>) {
  const life = new AbortController();
  const server = createServer({ headersTimeout: 5000, requestTimeout: 10000 });
  server.maxConnections = 8;
  server.listen({ host: "127.0.0.1", port: 0, exclusive: true });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw Error("Sign-in unavailable");
  }
  const host = "127.0.0.1:" + address.port;
  const callback = "http://" + host + "/oauth/callback";
  const request = beginGoogle(client, access, callback);
  let used = false;
  const timer = setTimeout(() => {
    cancel();
    void complete();
  }, 300000);
  function cancel() {
    clearTimeout(timer);
    life.abort();
    server.close();
    server.closeAllConnections();
  }
  server.on("request", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Connection", "close");
    if (used || req.method !== "GET" || req.headers.host !== host || !req.url?.startsWith("/oauth/callback?")) {
      res.writeHead(404).end();
      return;
    }
    const query = new URL(req.url, callback).searchParams;
    if (query.getAll("state").length !== 1 || query.get("state") !== request.state) {
      res.writeHead(400).end("Sign-in link unavailable. Return to Mission Control.");
      return;
    }
    used = true;
    const codes = query.getAll("code");
    const grant = !query.has("error") && codes.length === 1 && codes[0]
      ? await request.exchange(codes[0], life.signal).catch(() => undefined) : undefined;
    if (life.signal.aborted) {
      grant?.close();
      return;
    }
    clearTimeout(timer);
    server.close();
    const saved = await complete(grant).then(() => !!grant, () => false);
    grant?.close();
    res.writeHead(saved ? 200 : 400).end(saved
      ? "Google connected. Close this tab and return to Mission Control."
      : "Google was not connected. Close this tab and try again in Mission Control.");
  });
  return { url: request.url, cancel };
}
