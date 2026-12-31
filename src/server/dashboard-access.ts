import { hash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";
import express from "express";
import { rateLimit } from "express-rate-limit";
import { createRouteRateLimiter } from "./rate-limit.ts";
import { updateReturnRoute } from "../core/system/update-route.ts";
import { readAttempt } from "../../scripts/update-record.mjs";

function secret() {
  return randomBytes(32).toString("base64url");
}

function matches(value: unknown, expected: string) {
  if (!expected || typeof value !== "string") return false;
  const bytes = Buffer.from(value);
  return bytes.length === expected.length && timingSafeEqual(bytes, Buffer.from(expected));
}

export function checkDashboardPort(port: number) {
  if (port === 80) throw Error("Browsers omit port 80 from the dashboard origin. Choose another PORT.");
}

export function launchFile(root: string) {
  return join(root, "data", "auth", "open.html");
}

async function requirePrivate(path: string, directory: boolean) {
  const info = await lstat(path);
  if (!(directory ? info.isDirectory() : info.isFile()) ||
      (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077)))) {
    throw Error("Mission Control authentication files must be private and owned by the current user.");
  }
}

export async function readInstallationToken(root: string) {
  const dir = join(root, "data", "auth");
  const path = join(dir, "token");
  await requirePrivate(dir, true);
  await requirePrivate(path, false);
  const token = await readFile(path, "utf8");
  if (!/^[\w-]{43}$/.test(token)) throw Error("Invalid Mission Control API token file.");
  return token;
}

async function installationToken(root: string) {
  const dir = join(root, "data", "auth");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await requirePrivate(dir, true);
  const path = join(dir, "token");
  try {
    await writeFile(path, secret(), { mode: 0o600, flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  return readInstallationToken(root);
}

export function dashboardAccess(root: string) {
  const sessions = new Set<string>();
  const launchProofs = new Map<string, number>();
  const returnProofs = new Map<string, { expires: number; route: string }>();

  function issueSession() {
    const id = randomUUID();
    sessions.add(hash("sha256", id));
    if (sessions.size > 32) sessions.delete(sessions.values().next().value!);
    return id;
  }

  let host = "";
  let cookie = "";
  let token = "";
  let code = "";

  async function rotate() {
    const next = secret();
    const file = launchFile(root);
    const temporary = file + "." + secret();
    const html = `<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer">
<title>Mission Control</title>
<form action="http://${host}/auth/session" method="post" autocomplete="off">
<input type="hidden" name="destination" value="">
<input type="hidden" name="code" value="${next}"><button>Open Mission Control</button></form>
<script>
const destination = location.hash.slice(1);
if (destination === "sam" || destination === "capture" || destination === "needs-you") document.forms[0].elements.destination.value = destination;
document.forms[0].submit()
</script>`;
    try {
      await writeFile(temporary, html, { mode: 0o600, flag: "wx" });
      await rename(temporary, file);
      code = next;
    } finally {
      await rm(temporary, { force: true });
    }
  }

  async function initialize(port: number) {
    checkDashboardPort(port);
    host = "127.0.0.1:" + port;
    cookie = "mc_" + port;
    token = await installationToken(root);
    await rotate();
  }

  function authorize(req: IncomingMessage, upgrade = false) {
    const { origin, authorization } = req.headers;
    const site = req.headers["sec-fetch-site"];
    if (!host || req.headers.host !== host || (origin !== undefined && origin !== "http://" + host) ||
        (site !== undefined && site !== "same-origin" && site !== "none")) return 403;
    if (authorization !== undefined) return token && matches(authorization, "Bearer " + token) ? 200 : 401;
    const value = req.headers.cookie?.split(/;\s*/).find(item => item.startsWith(cookie + "="));
    if (!value || !sessions.has(hash("sha256", value.slice(cookie.length + 1)))) return 401;
    if ((upgrade || !["GET", "HEAD"].includes(req.method ?? "")) && !origin) return 403;
    return 200;
  }

  function protect(app: express.Express) {
    const outer = express();
    outer.use((req, res, next) => {
      res.set("X-Frame-Options", req.method === "GET" && req.path === "/" && req.query["ticketPane"] === "1" ? "SAMEORIGIN" : "DENY");
      if (!host || req.headers.host !== host) return res.status(403).end();
      next();
    });
    const parse = express.urlencoded({ extended: false, limit: 128, inflate: false });
    const signIn = rateLimit({ windowMs: 60_000, limit: 30, skipSuccessfulRequests: true });
    outer.post("/auth/update-proof", createRouteRateLimiter(30), express.json({ limit: 2048 }), (req, res) => {
      res.set("Cache-Control", "no-store");
      if (!req.headers.authorization || authorize(req) !== 200) return res.status(403).end();
      const attempt = readAttempt(root);
      if (!attempt || attempt.id !== req.body?.id || attempt.stage !== "starting" || attempt.result !== null ||
          req.headers.authorization === undefined) return res.status(403).end();
      const proof = secret();
      returnProofs.set(proof, { expires: Date.now() + 60_000, route: updateReturnRoute(req.body?.route) });
      if (returnProofs.size > 32) returnProofs.delete(returnProofs.keys().next().value!);
      res.json({ url: "http://" + host + "/auth/update#" + proof });
    });
    outer.get("/auth/update", (_req, res) => {
      res.set("Cache-Control", "no-store").set("Referrer-Policy", "no-referrer").type("html").send(`<!doctype html>
<meta charset="utf-8"><title>Mission Control</title><p id="status">Opening Mission Control...</p>
<script>
const proof = location.hash.slice(1);
history.replaceState(null, "", "/auth/update");
fetch("/auth/update/complete", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ proof }) })
  .then(async r => { if (!r.ok) throw Error(); const data = await r.json(); location.replace(data.route); })
  .catch(() => { document.getElementById("status").textContent = "Reopen Mission Control to sign in."; });
</script>`);
    });
    outer.post("/auth/update/complete", express.json({ limit: 2048 }), signIn, (req, res) => {
      res.set("Cache-Control", "no-store");
      if (req.headers.origin !== "http://" + host || req.headers["sec-fetch-site"] === "cross-site") return res.status(403).end();
      const proof = req.body?.proof;
      const entry = typeof proof === "string" ? returnProofs.get(proof) : undefined;
      if (typeof proof === "string") returnProofs.delete(proof);
      if (!entry || entry.expires < Date.now()) return res.status(403).end();
      res.cookie(cookie, issueSession(), { path: "/api", httpOnly: true, sameSite: "strict" });
      res.json({ route: entry.route });
    });
    outer.post("/auth/session", signIn, (req, res) => {
      res.set("Cache-Control", "no-store");
      if (req.headers.origin !== "null") return res.status(403).end();
      parse(req, res, (error?: unknown) => {
        if (error || !matches(req.body?.code, code)) return res.status(403).send("Reopen Mission Control to sign in.");
        // Consume before yielding so concurrent submissions cannot both succeed.
        code = "";
        void rotate().then(() => {
          const proof = secret();
          launchProofs.set(proof, Date.now() + 60_000);
          if (launchProofs.size > 32) launchProofs.delete(launchProofs.keys().next().value!);
          const destination = req.body?.destination;
          const target = destination === "capture" ? "/#/assistant?capture=1" : destination === "sam" ? "/#/assistant?menu=1" : destination === "needs-you" ? "/#/home" : "/";
          res.type("html").send(`<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer">
<title>Mission Control</title><p id="status">Opening Mission Control...</p>
<script>
const proof = "${proof}";
fetch("/api/auth/launch", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ proof }) })
  .then(response => { if (!response.ok) throw new Error(); location.replace(${JSON.stringify(target)}); })
  .catch(() => { document.getElementById("status").textContent = "Reopen Mission Control to sign in."; });
</script>`);
        }).catch(() => res.status(503).send("Restart Mission Control to sign in."));
      });
    });
    outer.post("/api/auth/launch", signIn, (req, res) => {
      res.set("Cache-Control", "no-store");
      if (req.headers.origin !== "http://" + host || req.headers["sec-fetch-site"] === "cross-site") return res.status(403).end();
      parse(req, res, (error?: unknown) => {
        const proof = req.body?.proof;
        const expires = typeof proof === "string" ? launchProofs.get(proof) : undefined;
        if (typeof proof === "string") launchProofs.delete(proof);
        if (error || !expires || expires < Date.now()) return res.status(403).end();
        const value = req.headers.cookie?.split(/;\s*/).find(item => item.startsWith(cookie + "="));
        if (!value || !sessions.has(hash("sha256", value.slice(cookie.length + 1)))) {
          res.cookie(cookie, issueSession(), { path: "/api", httpOnly: true, sameSite: "strict" });
        }
        res.status(204).end();
      });
    });
    // All clients share the loopback IP. Only refusals should consume its budget.
    const failedRequests = rateLimit({
      windowMs: 60_000, limit: 30,
      skip(req, res) {
        res.set("Cache-Control", "no-store");
        // The paired viewer redeems a registered proof without a dashboard cookie.
        const redeem = req.method === "POST" && req.originalUrl === "/api/assistant/access/redeem";
        const status = redeem ? 200 : authorize(req);
        res.locals["accessStatus"] = status;
        return status === 200;
      }
    });
    outer.use("/api", failedRequests, (_req, res, next) => {
      const status = res.locals["accessStatus"];
      if (status === 200) return next();
      if (status === 401) res.set("WWW-Authenticate", "Bearer");
      res.status(status === 401 ? 401 : 403).json({
        error: status === 401 ? "Open Mission Control to sign in." : "Request not allowed."
      });
    });
    outer.use(app);
    return outer;
  }
  return { initialize, protect, authorizeUpgrade: (req: IncomingMessage) => authorize(req, true) === 200 };
}
