import { createHash, createPublicKey, randomBytes, randomUUID, verify, type webcrypto } from "node:crypto";
import path from "node:path";
import { resolveProviderConditionsForTool } from "../agents/provider-conditions.ts";
import { getConnectorVault, type ConnectorVault } from "../../connectors/vault/index.ts";
import { updateJsonFile, withFileLock } from "../infra/fs.ts";

const issuer = "https://auth.openai.com";
export const planResource = "https://api.openai.com/v1";
const planScope = "chatgpt.tokens.use.direct";
const scopes = "openid profile email offline_access resource.invoke " + planScope;
const credentialKey = (root: string) =>
  "mission-control-chatgpt-" + createHash("sha256").update(path.resolve(root)).digest("hex");
const random = () => randomBytes(32).toString("base64url");
const reconnect = "Reconnect ChatGPT or select another configured agent.";

interface Registration {
  client: string;
  subject: string;
  scope: string;
  accessToken: string;
  refreshToken?: string;
  expires: number;
}
interface Attempt {
  ticket: string;
  callback: string;
  state: string;
  nonce: string;
  verifier: string;
  expires: number;
  previousSubject?: string;
  client: string;
}

async function verifiedSubject(jwt: string, client: string, nonce: string, http: typeof fetch): Promise<string> {
  const [header, body, signature, extra] = jwt.split(".");
  if (!header || !body || !signature || extra !== undefined) throw new Error("Invalid ChatGPT identity token.");
  const meta = JSON.parse(Buffer.from(header, "base64url").toString());
  if (meta.alg !== "RS256" || typeof meta.kid !== "string") throw new Error("Invalid ChatGPT identity signature.");
  const response = await http(issuer + "/.well-known/jwks.json", {
    redirect: "error",
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) throw new Error("OpenAI identity verification is unavailable.");
  const { keys } = (await response.json()) as {
    keys: (webcrypto.JsonWebKey & { kid: string; alg?: string; use?: string })[];
  };
  const key = keys.find(
    (k) => k.kid === meta.kid && k.kty === "RSA" && (!k.use || k.use === "sig") && (!k.alg || k.alg === "RS256")
  );
  if (
    !key ||
    !verify(
      "RSA-SHA256",
      Buffer.from(header + "." + body),
      createPublicKey({ key, format: "jwk" }),
      Buffer.from(signature, "base64url")
    )
  ) {
    throw new Error("Invalid ChatGPT identity signature.");
  }
  const claims = JSON.parse(Buffer.from(body, "base64url").toString());
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (
    claims.iss !== issuer ||
    !audiences.includes(client) ||
    ((audiences.length > 1 || claims.azp) && claims.azp !== client) ||
    typeof claims.exp !== "number" ||
    claims.exp <= Date.now() / 1000 ||
    claims.nonce !== nonce ||
    typeof claims.sub !== "string" ||
    !claims.sub
  )
    throw new Error("ChatGPT identity does not match this sign-in.");
  return claims.sub;
}

class ExchangeError extends Error {
  code: string;
  constructor(status: number, code: string) {
    super("ChatGPT authorization failed (" + status + "). " + reconnect);
    this.code = code;
  }
}

export class ChatGptPlan {
  private retryClient?: string;
  private readonly root: string;
  private readonly vault: ConnectorVault;
  private readonly http: typeof fetch;
  private readonly attempts = new Map<string, Attempt>();
  private notice = "";
  constructor(root: string, vault: ConnectorVault = getConnectorVault(root), http: typeof fetch = fetch) {
    this.root = root;
    this.vault = vault;
    this.http = http;
  }

  private async saved() {
    const data = await this.vault.get(credentialKey(this.root));
    return data ? (JSON.parse(data.accessToken) as Registration) : null;
  }

  private async save(registration: Registration) {
    try {
      await this.vault.set(credentialKey(this.root), { accessToken: JSON.stringify(registration) });
    } catch {
      throw new Error("Could not save ChatGPT credentials in the Mission Control vault.");
    }
  }

  private lock<T>(fn: () => Promise<T>) {
    return withFileLock(this.root, path.join(this.root, "data/state/native-agent-session"), fn);
  }

  async status() {
    const saved = await this.saved();
    const granted = Boolean(saved?.scope.split(/\s+/).includes(planScope));
    const connected = granted && Boolean(saved && (saved.expires > Date.now() || saved.refreshToken));
    return {
      connected,
      message:
        this.notice ||
        (connected
          ? "Uses your ChatGPT plan"
          : saved
            ? "ChatGPT plan permission is unavailable. " + reconnect
            : "Continue with ChatGPT to use your plan.")
    };
  }

  async begin(callback: string, ticket: string): Promise<string> {
    const redirect = new URL(callback);
    if (
      redirect.protocol !== "http:" ||
      redirect.hostname !== "127.0.0.1" ||
      redirect.pathname !== "/api/native-agent/callback"
    )
      throw new Error("ChatGPT requires a local callback.");
    const host = await updateJsonFile<string>(
      this.root,
      path.join(this.root, "data/state/native-agent-host.json"),
      "",
      (current) => current || "urn:uuid:" + randomUUID()
    );
    const previous = await this.saved();
    const client = previous?.client ?? this.retryClient ?? "dynamic_agent_client";
    const attempt = {
      ticket,
      callback,
      ...(previous ? { previousSubject: previous.subject } : {}),
      client,
      state: random(),
      nonce: random(),
      verifier: random(),
      expires: Date.now() + 600000
    };
    for (const [state, pending] of this.attempts) {
      if (pending.expires <= Date.now()) this.attempts.delete(state);
    }
    if (this.attempts.size >= 8) throw new Error("Finish an open ChatGPT sign-in or wait for it to expire.");
    this.attempts.set(attempt.state, attempt);
    const url = new URL(issuer + "/api/accounts/authorize");
    url.search = new URLSearchParams({
      client_id: client,
      ext_agent_host_id: host,
      ...(previous
        ? previous.scope.split(/\s+/).includes(planScope)
          ? {}
          : { prompt: "consent" }
        : client === "dynamic_agent_client"
          ? { agent_name_hint: "Mission Control" }
          : {}),
      response_type: "code",
      redirect_uri: callback,
      scope: scopes,
      resource: planResource,
      state: attempt.state,
      nonce: attempt.nonce,
      code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(attempt.verifier).digest("base64url")
    }).toString();
    return url.toString();
  }

  private async exchange(fields: Record<string, string>) {
    const response = await this.http(issuer + "/api/accounts/oauth/token", {
      method: "POST",
      body: new URLSearchParams({ ...fields, resource: planResource }),
      redirect: "error",
      signal: AbortSignal.timeout(20000)
    });
    if (!response.ok) {
      const failure = await response.json().catch(() => ({}));
      throw new ExchangeError(response.status, failure.error);
    }
    const data = await response.json();
    if (
      typeof data.access_token !== "string" ||
      !data.access_token ||
      data.token_type?.toLowerCase() !== "bearer" ||
      !Number.isFinite(data.expires_in) ||
      data.expires_in <= 0
    )
      throw new Error("Incomplete ChatGPT token response.");
    return data;
  }

  async returnToTicket(params: URLSearchParams): Promise<string> {
    const attempt = this.attempts.get(params.get("state") ?? "");
    if (!attempt || attempt.expires <= Date.now())
      throw new Error("ChatGPT sign-in state is invalid or expired.");
    try {
      return await this.finish(params);
    } catch {
      this.notice = "ChatGPT could not verify this sign-in. " + reconnect;
      return attempt.ticket;
    }
  }

  async finish(params: URLSearchParams): Promise<string> {
    const a = this.attempts.get(params.get("state") ?? "");
    if (!a || a.expires <= Date.now())
      throw new Error("ChatGPT sign-in state is invalid or expired.");
    this.attempts.delete(a.state);
    if (params.has("error")) {
      this.notice = "ChatGPT sign-in was declined. " + reconnect;
      return a.ticket;
    }
    const client = params.get("client_id") ?? a.client;
    const code = params.get("code");
    if (
      !client ||
      client === "dynamic_agent_client" ||
      !code ||
      (a.client !== "dynamic_agent_client" && client !== a.client)
    )
      throw new Error("ChatGPT registration did not match.");
    return this.lock(async () => {
      const data = await this.exchange({
        grant_type: "authorization_code",
        client_id: client,
        code,
        code_verifier: a.verifier,
        redirect_uri: a.callback
      }).catch((error) => {
        if (error instanceof ExchangeError && error.code === "invalid_grant") this.retryClient = client;
        throw error;
      });
      const subject = await verifiedSubject(data.id_token ?? "", client, a.nonce, this.http);
      const registeredSubject = (await this.saved())?.subject ?? a.previousSubject;
      if (registeredSubject && subject !== registeredSubject)
        throw new Error("ChatGPT identity changed during reconnect.");
      await this.save({
        client,
        subject,
        scope: typeof data.scope === "string" ? data.scope : "",
        accessToken: data.access_token,
        ...(typeof data.refresh_token === "string" ? { refreshToken: data.refresh_token } : {}),
        expires: Date.now() + data.expires_in * 1000
      });
      if (typeof data.scope === "string" && data.scope.split(/\s+/).includes(planScope)) {
        await resolveProviderConditionsForTool(this.root, "mission-control", undefined, ["authentication-failed"]);
      }
      this.notice = "";
      return a.ticket;
    });
  }

  async access(): Promise<string> {
    return this.lock(async () => {
      const saved = await this.saved();
      if (!saved?.scope.split(/\s+/).includes(planScope))
        throw new Error("ChatGPT plan permission is missing. " + reconnect);
      if (saved.expires > Date.now() + (saved.refreshToken ? 10000 : 0)) return saved.accessToken;
      if (!saved.refreshToken) throw new Error("ChatGPT authorization expired. " + reconnect);
      const data = await this.exchange({
        grant_type: "refresh_token",
        client_id: saved.client,
        refresh_token: saved.refreshToken
      }).catch(async (error) => {
        if (error instanceof ExchangeError && error.code === "invalid_grant") {
          const { refreshToken: _old, ...identity } = saved;
          await this.save({ ...identity, accessToken: "", scope: "", expires: 0 });
        }
        throw error;
      });
      const updated = {
        ...saved,
        accessToken: data.access_token,
        refreshToken: data.refresh_token ?? saved.refreshToken,
        expires: Date.now() + data.expires_in * 1000,
        scope: data.scope ?? saved.scope
      };
      await this.save(updated);
      if (!updated.scope.split(/\s+/).includes(planScope))
        throw new Error("ChatGPT plan permission is missing. " + reconnect);
      return updated.accessToken;
    });
  }
}
