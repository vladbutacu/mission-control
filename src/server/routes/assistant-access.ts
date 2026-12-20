import express from "express";

const access = "/api/assistant/access";
const redeem = access + "/redeem";
const parseDigest = express.raw({ type: "text/plain", limit: 64, inflate: false });

export function registerAssistantAccess(app: express.Express, activeViewer: () => string | null): void {
  const challenges = new Map<string, { viewer: string; expiresAt: number; used: boolean }>();

  app.all([access, redeem], (req, res) => {
    res.set("Cache-Control", "no-store");
    const deny = () => res.status(403).end();
    const viewer = activeViewer();
    const registering = req.originalUrl === access;
    const host = `127.0.0.1:${req.socket.localPort}`;
    if (!viewer || req.method !== "POST" || req.headers.host !== host ||
        req.headers.authorization !== undefined || req.headers["proxy-authorization"] !== undefined ||
        !/^text\/plain(?:;\s*charset=utf-8)?$/i.test(req.headers["content-type"] ?? "")) {
      return deny();
    }
    if (registering) {
      if (req.headers.origin !== "http://" + host || req.headers["x-sam-viewer-origin"] !== viewer) return deny();
    } else if (req.originalUrl !== redeem || req.headers.origin !== viewer ||
        req.headers.cookie !== undefined || req.headers["x-sam-viewer"] !== "1") {
      return deny();
    }

    parseDigest(req, res, (error?: unknown) => {
      if (error || viewer !== activeViewer() || !Buffer.isBuffer(req.body)) return deny();
      const digest = req.body.toString("utf8");
      if (!/^[a-f0-9]{64}$/.test(digest)) return deny();

      const now = Date.now();
      for (const [key, challenge] of challenges) {
        if (challenge.viewer !== viewer || challenge.expiresAt <= now) challenges.delete(key);
      }
      const existing = challenges.get(digest);
      if (registering) {
        if (existing || challenges.size >= 128) return deny();
        challenges.set(digest, { viewer, expiresAt: now + 15_000, used: false });
      } else {
        if (!existing || existing.used) return deny();
        existing.used = true;
      }
      res.status(204).end();
    });
  });
}
