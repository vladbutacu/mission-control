import http from "node:http";
import { timingSafeEqual } from "node:crypto";

const page = `<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Mission Control update</title>
<style>
:root { color-scheme: dark; font: 16px system-ui, sans-serif; background: #10131b; color: #e6e9f2 }
body { max-width: 42rem; margin: 12vh auto; padding: 1.5rem }
main { background: #191e29; border: 1px solid #343c4d; border-radius: 12px; padding: 2rem }
h1 { font-size: 1.6rem; margin: 0 0 1rem } p { line-height: 1.5 } #timing { color: #aab4c8 }
</style>
<main><h1>Mission Control update</h1><p id="status" role="status">Connecting to updater...</p><p id="timing"></p></main>
<script>
const key = location.hash.slice(1) || sessionStorage.getItem("mc-update-capability");
if (location.hash) { sessionStorage.setItem("mc-update-capability", key); history.replaceState(null, "", "/"); }
const status = document.getElementById("status");
const headers = { Authorization: "Bearer " + key };
async function poll() {
  try {
    if (!key) throw Error();
    const response = await fetch("/status", { headers, cache: "no-store" });
    if (!response.ok) throw Error();
    const data = await response.json();
    status.textContent = data.message || data.stage;
    document.getElementById("timing").textContent = data.timing || "";
    if (data.returnUrl) { sessionStorage.removeItem("mc-update-capability"); location.replace(data.returnUrl); return; }
    if (data.done) return;
  } catch { status.textContent = "The updater is unavailable. Reopen Mission Control to check its status."; return; }
  setTimeout(poll, 1000);
}
fetch("/ack", { method: "POST", headers }).then(r => { if (!r.ok) throw Error(); return poll(); })
  .catch(() => { status.textContent = "Could not connect to the updater. Reopen Mission Control."; });
</script>`;

export async function startHandoff({ capability, status }) {
  if (!/^[\w-]{43}$/.test(capability ?? "")) throw Error("invalid_capability");
  let origin = "";
  let acknowledged = false;
  const expected = Buffer.from("Bearer " + capability);
  const server = http.createServer((req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'");
    if (req.headers.host !== new URL(origin).host ||
        (req.headers.origin !== undefined && req.headers.origin !== origin) ||
        (req.headers["sec-fetch-site"] && !["same-origin", "none"].includes(req.headers["sec-fetch-site"]) &&
          !(req.method === "GET" && req.url === "/" && req.headers["sec-fetch-mode"] === "navigate"))) {
      res.writeHead(403).end(); return;
    }
    if (req.method === "GET" && req.url === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(page); return;
    }
    const supplied = Buffer.from(req.headers.authorization ?? "");
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      res.writeHead(403).end(); return;
    }
    if (req.method === "POST" && req.url === "/ack" && req.headers.origin === origin) {
      acknowledged = true;
      res.writeHead(204).end(); return;
    }
    if (req.method === "GET" && req.url === "/status") {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(status())); return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  origin = "http://127.0.0.1:" + server.address().port;
  return { origin, acknowledged: () => acknowledged, close: () => server.close() };
}
