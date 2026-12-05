import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { MemoryConnectorVault } from "../src/connectors/vault/memory.ts";
import { ChatGptPlan } from "../src/core/native-agent/chatgpt.ts";

it("binds the plan grant to verified identity, fresh state, exact callback and host", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "mc-native-auth-"));
  const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const vault = new MemoryConnectorVault();
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  let nonce = "";
  let scope = "openid";
  let ttl = 3600;
  let renewable = false;
  let refreshes = 0;
  const callback = "http://127.0.0.1:4827/api/native-agent/callback";
  const client = "oaiapp_fixture";
  const http = async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).endsWith("jwks.json"))
      return Response.json({ keys: [{ ...keys.publicKey.export({ format: "jwk" }), kid: "key" }] });
    expect(String(url)).toBe("https://auth.openai.com/api/accounts/oauth/token");
    const form = init?.body as URLSearchParams;
    if (form.get("grant_type") === "refresh_token") {
      refreshes++;
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }
    expect(form.get("redirect_uri")).toBe(callback);
    expect(form.get("client_id")).toBe(client);
    expect(form.get("code_verifier")?.length).toBeGreaterThanOrEqual(43);
    const claims = {
      sub: "user",
      iss: "https://auth.openai.com",
      aud: client,
      exp: Date.now() / 1000 + 300,
      nonce
    };
    const signed = encode({ alg: "RS256", kid: "key" }) + "." + encode(claims);
    const id = signed + "." + sign("RSA-SHA256", Buffer.from(signed), keys.privateKey).toString("base64url");
    return Response.json({
      access_token: "fixture-only",
      token_type: "Bearer",
      id_token: id,
      expires_in: ttl,
      ...(renewable ? { refresh_token: "fixture-refresh" } : {}),
      scope
    });
  };
  try {
    await ensureHarnessRepository(root);
    const auth = new ChatGptPlan(root, vault, http);
    const start = () => auth.begin(callback, "ticket");
    const first = new URL(await start());
    const q = first.searchParams;
    const finish = (state: string) => auth.finish(new URLSearchParams({ state, code: "code", client_id: client }));
    expect(q.get("client_id")).toBe("dynamic_agent_client");
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(q.get("agent_name_hint")).toBe("Mission Control");
    await expect(finish("wrong")).rejects.toThrow(/state/i);
    nonce = q.get("nonce")!;
    expect(await finish(q.get("state")!)).toBe("ticket");
    await expect(auth.access()).rejects.toThrow(/permission/i);
    const second = new URL(await start()).searchParams;
    expect(second.get("client_id")).toBe(client);
    expect(second.get("ext_agent_host_id")).toBe(q.get("ext_agent_host_id"));
    expect(second.get("prompt")).toBe("consent");
    scope = "openid resource.invoke chatgpt.tokens.use.direct";
    await expect(finish(second.get("state")!)).rejects.toThrow(/identity/i);
    const third = new URL(await start()).searchParams;
    nonce = third.get("nonce")!;
    ttl = 5;
    await finish(third.get("state")!);
    expect(await auth.access()).toBe("fixture-only");
    await expect(finish(third.get("state")!)).rejects.toThrow(/state/i);
    renewable = true;
    const fourth = new URL(await start()).searchParams;
    nonce = fourth.get("nonce")!;
    await finish(fourth.get("state")!);
    await expect(auth.access()).rejects.toThrow(/Reconnect/);
    expect((await auth.status()).connected).toBe(false);
    await expect(auth.access()).rejects.toThrow(/permission/);
    expect(refreshes).toBe(1);
    expect(new URL(await start()).searchParams.get("client_id")).toBe(client);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
