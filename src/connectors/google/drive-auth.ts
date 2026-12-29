import { randomUUID } from "node:crypto";
import type { GoogleAttempt } from "../../shared/google-connectors.ts";
import { startLogin } from "./login.ts";
import { restoreGoogle, type GoogleClient, type GoogleCredentials, type GoogleGrant } from "./oauth.ts";
import { requireGoogle } from "./reads.ts";

type DriveConnection = { id: string; credentials: GoogleCredentials; paused?: "denied" };
type Attempt = { result: GoogleAttempt; cancel?: () => void };
type Options = {
  client(): Promise<GoogleClient | undefined>;
  connection(): Promise<DriveConnection | undefined>;
  update(change: (drive: DriveConnection | undefined) => DriveConnection | undefined, committed?: () => void): Promise<void>;
  attempts: Map<string, Attempt>;
  stopped(): boolean;
  changed(): void;
};

export function createGoogleDriveAuth(options: Options) {
  let grant: GoogleGrant | undefined;
  let denied = false;

  async function connect() {
    const config = await options.client();
    requireGoogle(config && !options.stopped());
    const id = randomUUID();
    const login = await startLogin(config, { gmail: false, calendar: false, drive: true }, async session => {
      const attempt = options.attempts.get(id);
      if (!attempt || attempt.result.status !== "pending") throw Error("Sign-in ended");
      if (!session) { attempt.result = { status: "failed" }; return; }
      const currentClient = await options.client();
      requireGoogle(currentClient?.clientId === config.clientId && currentClient.clientSecret === config.clientSecret);
      const credentials = session.credentials();
      try {
        await options.update(() => ({ id: randomUUID(), credentials }), () => {
          grant?.close();
          grant = undefined;
          denied = false;
          attempt.result = { status: "connected" };
          options.changed();
        });
      } catch {
        if (attempt.result.status === "pending") attempt.result = { status: "failed" };
        throw Error("Drive access could not be saved");
      }
    });
    if (options.stopped()) { login.cancel(); throw Error("Sign-in ended"); }
    const timer = setTimeout(() => options.attempts.delete(id), 10 * 60_000);
    timer.unref();
    options.attempts.set(id, { result: { status: "pending" }, cancel: login.cancel });
    return { id, url: login.url };
  }

  async function access() {
    const row = await options.connection();
    const config = await options.client();
    if (!row || !config || row.paused || denied || options.stopped()) return undefined;
    if (!grant) {
      const id = row.id;
      grant = restoreGoogle(config, { gmail: false, calendar: false, drive: true }, row.credentials, {
        rotated: tokens => options.update(current => {
          requireGoogle(current?.id === id);
          return { ...current, credentials: { ...current.credentials, tokens } };
        }),
        async denied() {
          if (!grant) return;
          denied = true;
          options.changed();
          await options.update(current => current?.id === id ? { ...current, paused: "denied" } : current);
        },
      });
    }
    const current = grant;
    return {
      id: row.id,
      email: row.credentials.email,
      async token(signal: AbortSignal) {
        const url = new URL("https://www.googleapis.com/drive/v3/files");
        url.search = new URLSearchParams({ pageSize: "1", fields: "files(id)" }).toString();
        const response = await current.driveRequest(url, signal);
        await response.body?.cancel();
        return current.credentials().tokens.access;
      },
      file(id: string, signal: AbortSignal) {
        const url = new URL("https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(id));
        url.searchParams.set("fields", "id,name,mimeType,modifiedTime,version,headRevisionId,webViewLink");
        return current.driveRequest(url, signal);
      },
      export(id: string, signal: AbortSignal) {
        const url = new URL(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}/export`);
        url.searchParams.set("mimeType", "text/plain");
        return current.driveRequest(url, signal);
      },
    };
  }

  async function disconnect() {
    await options.update(() => undefined, () => {
      grant?.close();
      grant = undefined;
      denied = false;
      options.changed();
    });
  }

  return { connect, access, disconnect, connected: () => !denied && !!grant,
    close() { grant?.close(); grant = undefined; denied = true; } };
}
