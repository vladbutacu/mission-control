import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { loadSamConfig } from "../src/assistant/personal/config.ts";

async function profile() {
  const home = await mkdtemp(join(tmpdir(), "assistant-profile-"));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  const file = join(home, "assistant.json");
  const save = async (value: object) => writeFile(file, JSON.stringify(value), { mode: 0o600 });
  const read = () => loadSamConfig(file, { MODEL_KEY: "synthetic-token" }, home);
  return { home, save, read };
}

const inference = { name: "Acorn", api: "openai-completions", model: "custom", baseUrl: "http://127.0.0.1:8123/v1" };

it("loads a self-hosted model without Pi files, a Google account or an API key", async () => {
  const { save, read } = await profile();
  await save({ inference, timeZone: "Pacific/Auckland" });
  const config = await read();
  expect(config.inference).toEqual(inference);
  expect(config.timeZone).toBe("Pacific/Auckland");
  expect(config.google).toBeUndefined();
});

it("resolves only the selected Pi model with its native limits and explicit API", async () => {
  const { home, save, read } = await profile();
  const agent = join(home, ".pi", "agent");
  await mkdir(agent, { recursive: true });
  const provider = { baseUrl: "https://example.invalid/v1", api: "openai-completions",
    models: [{ id: "custom", contextWindow: 8192, maxTokens: 1024 }] };
  await writeFile(join(agent, "models.json"), JSON.stringify({ providers: {
    wrong: { ...provider, baseUrl: "https://wrong.invalid" }, chosen: provider,
  } }));
  await writeFile(join(agent, "auth.json"), JSON.stringify({ chosen: { type: "api_key", key: "chosen-secret" } }));
  await save({ inference: { piProvider: "chosen", model: "custom", api: "openai-responses", reasoning: "high" } });
  expect((await read()).inference).toEqual({ name: "chosen", model: "custom", baseUrl: provider.baseUrl,
    api: "openai-responses", reasoning: "high", apiKey: "chosen-secret", contextWindow: 8192, maxTokens: 1024 });
  await save({ inference: { piProvider: "unknown", model: "custom" } });
  await expect(read()).rejects.toThrow();
});

it("loads the selected hosted model and a separate Google desktop client", async () => {
  const { home, save, read } = await profile();
  await writeFile(join(home, "client.json"), JSON.stringify({ installed: { client_id: "desktop", client_secret: "test-secret" } }));
  await save({ inference: { ...inference, baseUrl: "https://host.invalid/v1", apiKeyEnv: "MODEL_KEY" },
    google: { clientFile: "client.json" } });
  expect(await read()).toMatchObject({ inference: { apiKey: "synthetic-token", baseUrl: "https://host.invalid/v1" },
    google: { clientId: "desktop", clientSecret: "test-secret" } });
});

it.each([{ apiKeyEnv: "UNKNOWN" }, { apiKey: "never in the error" }, { api: "wrong" }, { allowInsecureHttp: "yes" },
  { model: "" }, { maxTokens: 600, contextWindow: 500 }])("refuses ambiguous or incomplete config %#", async bad => {
  const { save, read } = await profile();
  await save({ inference: { ...inference, ...bad } });
  await expect(read()).rejects.toThrow("Check Sam");
});
