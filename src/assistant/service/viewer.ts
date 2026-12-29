import { projectNotices, noticeControl, type NoticeSession } from "./notices.ts";
import { recordControl, type RecordSession } from "./record-controls.ts";
import { projectChecks, reviewControl, type CheckSession } from "./review-controls.ts";
import { projectSources, sourceControl, type ReviewSession } from "./source-controls.ts";
import { clarifyMemory, memoryControl, projectMemory, type MemorySession } from "./memory-controls.ts";
import { chat, clearChat, projectDiscussion, type Discussion, type SampleChat, type Supply } from "./discussion.ts";
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { startViewer } from "./loopback.ts";
import { dashboardOrigin } from "./viewer-origin.ts";
import type { SampleHistory } from "./sample-history.ts";
import type { startAdvisoryService } from "./supervisor.ts";
import type { PersonalChannel } from "../personal/channel.ts";

type Worker = Awaited<ReturnType<typeof startAdvisoryService>>;
type Service = Pick<Worker, "exited" | "health" | "read" | "subscribe"> &
  Partial<Pick<Worker, "sources" | "changeSource" | "manage" | "review" | "clarify" | "discuss" | "previewReview" |
    "adjustReview" | "chooseDecision" | "deliver">>;
type Grant = { code: string; expiresAt: number };
type Session = ReviewSession & CheckSession & MemorySession & NoticeSession & RecordSession & Discussion &
  { expiresAt: number };
const sessionLifetime = 300000;
const assets = new Map<string, readonly [string, string]>([
  ["/", ["index.html", "text/html"]],
  ["/viewer.js", ["viewer.js", "text/javascript"]],
  ["/rolldown-runtime.js", ["rolldown-runtime.js", "text/javascript"]],
  ["/assistant-visual.js", ["assistant-visual.js", "text/javascript"]],
  ["/activity-plot.js", ["activity-plot.js", "text/javascript"]],
  ["/memory-plot.js", ["memory-plot.js", "text/javascript"]],
  ["/installSVGRenderer.js", ["installSVGRenderer.js", "text/javascript"]],
  ["/viewer.css", ["viewer.css", "text/css"]],
] as const);

async function navigate(req: IncomingMessage, res: ServerResponse, parent: string | undefined) {
  const file = assets.get(req.url ?? "");
  if (!file || (!parent && req.headers["sec-fetch-dest"] === "iframe")) return res.writeHead(404).end();
  const base = import.meta.url.endsWith(".ts") ? "../../../dist/viewer/" : "./viewer/";
  const content = await readFile(new URL(base + file[0], import.meta.url)).catch(() => null);
  if (!content) return res.writeHead(503).end();
  res.setHeader("Content-Type", file[1] + "; charset=utf-8");
  res.end(content);
}

type Options = { reply?: Supply; sampleChat?: never; personal?: never } |
  { sampleChat: SampleChat; reply?: never; personal?: never } | { personal: PersonalChannel; reply?: never; sampleChat?: never };

export async function startPrivateViewer(service: Service, { reply, sampleChat, personal }: Options = {}) {
  if ([reply, sampleChat, personal].filter(Boolean).length > 1) throw Error("Choose one chat responder");
  const sessions = new Map<string, Session>();
  let grant: Grant | undefined;
  let dashboard: string | undefined;
  let history: SampleHistory | undefined;
  let reset = Promise.resolve(true);
  let admissions = new AbortController();
  let closed = false;
  let revision = 0;
  let lastCheck = Date.now();

  function invalidate(context?: string) {
    for (const session of sessions.values()) {
      if (session.sample && session.sample.context !== context) {
        delete session.sample;
        delete session.clearChat;
        session.answering?.abort();
      }
    }
  }

  async function readSample() {
    try {
      const snapshot = await service.read();
      if (snapshot.health.coverage !== "synthetic") throw Error("Sample data required");
      // The remaining lifetime counts down between identical reads.
      const { advisoriesValidFor: _remaining, ...data } = snapshot;
      const context = createHash("sha256").update(JSON.stringify(data)).digest("hex");
      invalidate(context);
      return { snapshot, context };
    } catch (error) {
      invalidate();
      throw error;
    }
  }

  function revoke(token: string) {
    const session = sessions.get(token);
    session?.answering?.abort();
    session?.stream?.end();
    sessions.delete(token);
  }

  function expire() {
    const now = Date.now();
    const suspended = now < lastCheck || now - lastCheck > 5000;
    lastCheck = now;
    if (suspended) {
      admissions.abort();
      admissions = new AbortController();
    }
    if (suspended || (grant && now >= grant.expiresAt)) grant = undefined;
    for (const [token, session] of sessions) {
      if (session.check && now >= session.check.expiresAt) delete session.check;
      if (session.clearChat && now >= session.clearChat.expiresAt) delete session.clearChat;
      if (session.edit && now >= session.edit.expiresAt) delete session.edit;
      if (session.page && now >= session.page.expiresAt) delete session.page;
      if (suspended || now >= session.expiresAt) revoke(token);
    }
  }

  function broadcast(event: string) {
    expire();
    for (const session of sessions.values()) {
      if (session.stream && !session.stream.write(event)) session.stream.destroy();
    }
  }

  async function serve(req: IncomingMessage, res: ServerResponse) {
    const parent = req.method === "GET" && req.url === "/" ? dashboard : undefined;
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'" +
      "; frame-ancestors " + (parent ?? "'none'") + "; form-action 'none'; base-uri 'none'");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("Referrer-Policy", "same-origin");
    if (req.method === "GET") {
      if (req.url === "/v1/dashboard" && dashboard) return finish(200, { origin: dashboard });
      await navigate(req, res, parent);
      return;
    }
    function finish(status: number, data?: unknown) {
      res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(data));
    }
    const editing = req.url === "/v1/reviews/preview" && req.headers["x-action"] === "edit";
    const maxLength = personal && req.url === "/v1/chat/draft" ? 51200 :
      personal && /^\/v1\/chat\/(new|select|version|rename|delete|discuss)$/.test(req.url ?? "") ? 24576 :
      personal && (req.url === "/v1/personal/edit-routine" || req.url === "/v1/personal/edit-reminder") ? 8192 :
      personal && ["/v1/ticket-handoff", "/v1/drive", "/v1/slack"].includes(req.url ?? "") ? 24576 :
      personal && req.url === "/v1/engineering-briefing" ? 8192 :
      personal && req.url === "/v1/project-knowledge" ? 8192 :
      personal && req.url === "/v1/project-access" ? 512 :
      personal && req.url === "/v1/personal/unlink" ? 128 :
      personal && req.url === "/v1/personal/remove-reminder" ? 64 :
      personal && req.url === "/v1/personal/revise" ? 49152 : editing ? 24576 :
      req.url === "/v1/chat" || req.url === "/v1/memory/records" || (personal && req.url === "/v1/personal/correct") ? 8192 : 0;
    if (req.method !== "POST" || req.headers["transfer-encoding"] || Number(req.headers["content-length"] ?? 0) > maxLength) {
      return finish(422);
    }
    expire();
    const auth = req.headersDistinct["authorization"];
    if (closed || auth?.length !== 1 || !auth[0]?.startsWith("Bearer ")) return finish(401);
    const token = auth[0].slice(7);
    function admit() {
      if (closed || res.destroyed || sessions.size >= 16) return finish(401);
      const key = randomBytes(32).toString("base64url");
      const expiresAt = Date.now() + sessionLifetime;
      sessions.set(key, { expiresAt });
      return finish(200, { token: key, expiresAt });
    }
    if (req.url === "/v1/session") {
      if (!dashboard || !/^[a-f0-9]{64}$/.test(token) || sessions.size >= 16) return finish(401);
      const signal = AbortSignal.any([admissions.signal, AbortSignal.timeout(3000)]);
      const result = await fetch(dashboard + "/api/assistant/access/redeem", {
        method: "POST", cache: "no-store", credentials: "omit", redirect: "error", signal,
        headers: { Origin: viewer.origin, "Content-Type": "text/plain", "X-Sam-Viewer": "1" },
        body: createHash("sha256").update(token).digest("hex"),
      }).catch(() => null);
      expire();
      if (result?.status !== 204 || signal.aborted) {
        await result?.body?.cancel().catch(() => {});
        return finish(401);
      }
      return admit();
    }
    if (req.url === "/v1/unlock") {
      if (dashboard || !grant || grant.code !== token || sessions.size >= 16) return finish(401);
      grant = undefined;
      return admit();
    }
    const session = sessions.get(token);
    if (!session) return finish(401);
    const start = revision;
    function valid() {
      expire();
      return sessions.get(token) === session && revision === start;
    }
    function respond(status: number, data?: unknown) {
      function complete(ready: boolean) {
        expire();
        if (sessions.get(token) !== session) return finish(401);
        return ready ? finish(status, data) : finish(503);
      }
      if (history && status < 400) void reset.then(complete);
      else complete(true);
    }
    if (personal && req.url !== "/v1/updates" && req.url !== "/v1/lock") {
      if (!dashboard) return finish(401);
      return personal.serve(dashboard, session, req, res, () => !res.destroyed && valid(), respond)
        .catch(() => respond(valid() ? 503 : 409));
    }
    async function erasing<T>(allowed: () => boolean, perform: () => Promise<T>, committed: (result: T) => boolean) {
      if (!history) return perform();
      const active = () => allowed() && !res.destroyed && valid();
      if (!await reset) throw Error("Chat erasure failed");
      const settle = await history.beginErase(active);
      let accepted = false;
      try {
        if (!active()) throw Error("Review expired");
        // A stopped worker can return the same blocked result as an explicit refusal.
        accepted = true;
        const result = await perform();
        accepted = closed || committed(result);
        return result;
      } finally {
        await reset;
        await settle(accepted);
      }
    }
    switch (req.url) {
      case "/v1/notices/attempt":
      case "/v1/notices/receive":
      case "/v1/notices/present":
      case "/v1/notices/acknowledge": {
        if (!service.deliver) return finish(404);
        return noticeControl(service.deliver, session, req, () => !res.destroyed && valid(), respond,
          () => broadcast("update\n")).catch(() => respond(503));
      }
      case "/v1/reviews/preview":
      case "/v1/reviews/confirm":
      case "/v1/reviews/cancel": {
        const { adjustReview } = service;
        if (!adjustReview && !service.chooseDecision) return finish(404);
        const controls: Parameters<typeof reviewControl>[0] = adjustReview && history ? {
          ...service, adjustReview: (change, active) => change.action === "forget"
            ? erasing(active, () => adjustReview(change, active), Boolean)
            : adjustReview(change, active),
        } : service;
        return reviewControl(controls, session, req, () => !res.destroyed && valid(), respond)
          .catch(() => respond(valid() ? 503 : 409));
      }
      case "/v1/chat/clear/preview":
      case "/v1/chat/clear/confirm":
      case "/v1/chat/clear/cancel": {
        if (!history) return finish(404);
        return clearChat(req, session, history, () => !res.destroyed && valid(), respond, () => {
          invalidate();
          broadcast("update\n");
        }).catch(() => respond(503));
      }
      case "/v1/chat": {
        const responder = sampleChat ? { sampleChat, ...(history && { history }), read: async () => (await readSample()).snapshot }
          : reply && service.discuss ? { read: service.read, discuss: service.discuss, reply } : null;
        if (!responder) return finish(503);
        return chat(req, res, session, responder, () => !res.destroyed && valid(),
          respond, () => {
            if (history) broadcast("update\n");
            else if (session.stream && !session.stream.write("update\n")) session.stream.destroy();
          })
          .catch(() => respond(valid() ? 503 : 409));
      }
      case "/v1/memory/records": {
        const { manage } = service;
        if (!manage) return finish(404);
        return recordControl((lease, input, active) =>
          input.op === "confirm" && (input.edit.action === "forget" || input.edit.action === "clear")
            ? erasing(active, () => manage(lease, input, active), result => result.kind === "receipt")
            : manage(lease, input, active), session, req, () => !res.destroyed && valid(), respond)
          .catch(() => respond(valid() ? 503 : 409));
      }
      case "/v1/memory/clarify": {
        if (!service.clarify) return finish(404);
        return clarifyMemory(service.clarify, session, req, valid, respond)
          .catch(() => respond(valid() ? 503 : 409));
      }
      case "/v1/memory/preview":
      case "/v1/memory/confirm":
      case "/v1/memory/cancel": {
        const { review, read } = service;
        if (!review) return finish(404);
        const forget = session.pending?.binding.forget;
        return memoryControl({ read, review: (ref, active) => forget
          ? erasing(active, () => review(ref, active), result => result.status === "forgotten")
          : review(ref, active) }, session, req, valid, respond)
          .catch(() => respond(valid() ? 503 : 409));
      }
      case "/v1/sources/preview":
      case "/v1/sources/confirm":
      case "/v1/sources/cancel": {
        const { sources, changeSource } = service;
        if (!sources || !changeSource) return finish(404);
        return sourceControl({ sources, changeSource: (change, active) => change.action === "purge" && active
          ? erasing(active, () => changeSource(change, active), Boolean)
          : changeSource(change, active) }, session, req, valid, respond)
          .catch(() => respond(valid() ? 503 : 409));
      }
      case "/v1/lock":
        revoke(token);
        return finish(204);
      case "/v1/updates":
        session.stream?.end();
        session.stream = res;
        session.client = randomBytes(24).toString("base64url");
        res.once("close", () => { if (session.stream === res) delete session.stream; });
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.write("update\n");
        return;
      case "/v1/inbox": {
        const sample = sampleChat ? await readSample().catch(() => null) : null;
        const snapshot = sampleChat ? sample?.snapshot : await service.read().catch(() => null);
        expire();
        if (sessions.get(token) !== session) return finish(401);
        if (!snapshot) return finish(503);
        const sources = service.sources ? await service.sources().catch(() => null) : [];
        if (!valid()) return finish(sessions.has(token) ? 409 : 401);
        if (!sources) {
          if (sampleChat) invalidate();
          return finish(503);
        }
        if (sample && history && (sources.length !== 1 || sources[0]?.state !== "active" || !history.matches(sources[0].scope))) {
          invalidate();
        } else if (sample && history) {
          const saved = await reset && await history.read().catch(() => null);
          if (!valid()) return respond(409);
          if (!saved) return respond(503);
          if (session.sample?.revision !== saved.revision) session.sample = { context: sample.context, ...saved };
        } else if (sample) session.sample ??= { context: sample.context, turns: [] };
        const advisories = projectMemory(session, snapshot.advisories ?? []);
        const discussion = projectDiscussion(session, snapshot);
        return finish(200, { ...projectNotices(session, projectChecks(session, snapshot)), ...(snapshot.advisories && { advisories }),
          ...(discussion && { discussion }),
          ...(session.sample && { conversation: true, sampleChat: {
            turns: session.sample.turns, revision: session.sample.revision, earlier: session.sample.earlier,
          } }),
          ...(reply && service.discuss && { conversation: true }),
          ...(sources.length && { sources: projectSources(session, sources) }) });
      }
      default: return finish(404);
    }
  }

  let timer: ReturnType<typeof setInterval> | undefined;
  let unsubscribe: (() => void) | undefined;
  const viewer = await startViewer(service, { host: "::1" }, {
    ...(personal && { interactive: true }),
    serve,
    close() {
      closed = true;
      admissions.abort();
      grant = undefined;
      clearInterval(timer);
      for (const token of sessions.keys()) revoke(token);
      unsubscribe?.();
    },
  });
  try {
    if (closed) throw Error("Viewer stopped");
    personal?.watch(reset => {
      if (reset) invalidate();
      broadcast(reset ? "erase\n" : "update\n");
    });
    unsubscribe = service.subscribe(event => {
      revision++;
      const store = history;
      if (store && (event === "erase" || event === "memory")) {
        reset = reset.then(async healthy => {
          await store.invalidate(event);
          return healthy;
        }).catch(() => false);
      }
      if (event === "erase") {
        // A free-form question or an unsent edit can quote a different topic.
        for (const session of sessions.values()) {
          session.answering?.abort();
          delete session.sample;
          delete session.clearChat;
          delete session.discussion;
          delete session.check;
          delete session.pending;
          delete session.edit;
          delete session.page;
          delete session.question;
          session.proposals?.clear();
          session.topics?.clear();
          session.decisions?.clear();
          session.checks?.clear();
        }
        return broadcast("erase\n");
      }
      if (sampleChat) invalidate();
      broadcast("update\n");
    });
    timer = setInterval(() => broadcast(".\n"), 1000);
  } catch (error) {
    await viewer.stop();
    throw error;
  }
  return {
    ...viewer,
    async stop() {
      await viewer.stop();
      if (!await reset) throw Error("Chat erasure failed");
    },
    pairDashboard(origin: string, conversation?: SampleHistory) {
      const paired = dashboardOrigin(origin);
      if (!paired || (!sampleChat && (!personal || conversation)) || dashboard || closed || grant || sessions.size) {
        throw Error("Cannot pair dashboard");
      }
      dashboard = paired;
      history = conversation;
    },
    issueGrant(): Grant {
      if (closed) throw Error("Viewer stopped");
      if (dashboard || personal) throw Error("Use Mission Control");
      expire();
      grant = { code: randomBytes(9).toString("base64url"), expiresAt: Date.now() + 60000 };
      return { ...grant };
    },
  };
}
