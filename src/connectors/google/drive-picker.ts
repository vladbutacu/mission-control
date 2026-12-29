import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";

export type PickerSettings = { token: string; apiKey: string; appId: string };

const js = (value: string) => JSON.stringify(value).replace(/[<\u2028\u2029]/gu, char => {
  if (char === "<") return "\\u003c";
  if (char === "\u2028") return "\\u2028";
  return "\\u2029";
});

function html(settings: PickerSettings, nonce: string, scriptNonce: string) {
  return `<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>Choose a Drive document</title>
<main><p id="status">Loading Google Drive Picker…</p></main>
<script nonce="${scriptNonce}">
const token=${js(settings.token)}, apiKey=${js(settings.apiKey)}, appId=${js(settings.appId)};
const nonce=${js(nonce)};
function done(ids){ fetch("/selection",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({nonce,ids})})
 .then(()=>{document.querySelector("main").textContent="Selection returned to Mission Control. You can close this window."})
 .catch(()=>{document.querySelector("main").textContent="Selection failed. Return to Mission Control and try again."}); }
function picker(){ const view=new google.picker.DocsView(google.picker.ViewId.DOCUMENTS).setMimeTypes("application/vnd.google-apps.document").setMode(google.picker.DocsViewMode.LIST);
 new google.picker.PickerBuilder().setAppId(appId).setDeveloperKey(apiKey).setOAuthToken(token).addView(view)
 .setOrigin(location.protocol+"//"+location.host).setCallback(data=>{ if(data.action===google.picker.Action.PICKED) done(data.docs.map(doc=>doc.id)); else if(data.action===google.picker.Action.CANCEL) window.close(); }).build().setVisible(true); }
function load(){ gapi.load("picker",{callback:picker}); }
</script><script async defer src="https://apis.google.com/js/api.js?onload=load"></script>`;
}

export async function startDrivePicker(settings: PickerSettings) {
  if (!settings.token || !settings.apiKey || !/^\d+$/.test(settings.appId)) {
    throw Error("Drive Picker is not configured");
  }
  const nonce = randomBytes(24).toString("base64url");
  const scriptNonce = randomBytes(18).toString("base64url");
  const server = createServer({ headersTimeout: 5000, requestTimeout: 5000 });
  server.maxConnections = 4;
  server.listen({ host: "127.0.0.1", port: 0, exclusive: true });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") { server.close(); throw Error("Drive Picker unavailable"); }
  const host = `localhost:${address.port}`;
  const timer = setTimeout(() => close(), 5 * 60_000);
  timer.unref();
  let used = false;
  let selected: string[] | undefined;
  function close() { clearTimeout(timer); server.close(); server.closeAllConnections(); }
  server.on("request", (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("Content-Security-Policy", `default-src 'none'; script-src 'nonce-${scriptNonce}' https://apis.google.com; connect-src 'self' https://www.googleapis.com https://accounts.google.com; frame-src https://*.google.com https://accounts.google.com; style-src 'unsafe-inline'; img-src data: https://*.google.com; form-action 'none'; base-uri 'none'; frame-ancestors 'none'`);
    if (req.headers.host !== host) {
      res.writeHead(404).end();
      return;
    }
    res.setHeader("Connection", "close");
    if (req.method === "GET" && req.url === `/?n=${nonce}` && !used) {
      used = true;
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(html(settings, nonce, scriptNonce));
      return;
    }
    if (req.method === "POST" && req.url === "/selection" && req.headers.origin === `http://${host}` &&
      req.headers["content-type"]?.startsWith("application/json") && !selected) {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", chunk => { body += chunk; if (body.length > 16_384) req.destroy(); });
      req.on("end", () => {
        try {
          const value = JSON.parse(body) as { nonce?: string; ids?: unknown };
          if (value.nonce !== nonce || !Array.isArray(value.ids) || value.ids.length < 1 || value.ids.length > 12 ||
            value.ids.some(id => typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,256}$/.test(id))) throw Error();
          selected = [...new Set(value.ids as string[])];
          res.writeHead(204).end();
        } catch { res.writeHead(400).end(); }
      });
      return;
    }
    res.writeHead(404).end();
  });
  return { url: `http://${host}/?n=${nonce}`, nonce, selection() { const value = selected; selected = undefined; return value; }, close };
}
