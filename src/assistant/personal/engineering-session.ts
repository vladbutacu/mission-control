import { randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { engineeringAccess } from "../engineering-status.ts";
import { viewerInput } from "../service/viewer-input.ts";
import type { Discussion } from "../service/discussion.ts";
import type { EngineeringCommand } from "../../shared/assistant-engineering.ts";

type Access = ReturnType<typeof engineeringAccess>;

export function engineeringSession(access: Access) {
  const pending = new WeakMap<Discussion, { token: string; preview: Awaited<ReturnType<Access["preview"]>>; expires: number }>();
  async function handle(session: Discussion, req: IncomingMessage, valid: () => boolean, changed: () => void,
    finish: (status: number, body?: unknown) => void) {
    const input = await viewerInput(req).catch(() => null) as EngineeringCommand | null;
    if (!input || typeof input !== "object" || Object.keys(input).length !== 2 ||
        typeof input.ref !== "string" || input.ref.length > 128 ||
        !["preview", "confirm", "revoke"].includes(input.action)) return finish(422);
    if (!valid()) return finish(409);
    if (input.action === "preview") {
      const preview = await access.preview(input.ref);
      if (!valid()) return finish(409);
      const token = randomBytes(32).toString("base64url");
      pending.set(session, { token, preview, expires: Date.now() + 30000 });
      return finish(200, { ref: token, name: preview.name, destination: preview.destination, fields: preview.fields });
    }
    if (input.action === "confirm") {
      const challenge = pending.get(session);
      pending.delete(session);
      if (!challenge || challenge.token !== input.ref || challenge.expires <= Date.now()) return finish(409);
      await access.confirm(challenge.preview, valid);
    } else {
      await access.revoke(input.ref, valid);
    }
    changed();
    return finish(204);
  }
  return { handle };
}
