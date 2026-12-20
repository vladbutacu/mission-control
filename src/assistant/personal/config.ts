import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { GoogleClient } from "../../connectors/google/oauth.ts";
import { createInference, type Inference } from "./inference.ts";

export type SamConfig = { piProvider?: string; inference: Inference; timeZone: string; google?: GoogleClient; directory: string };
type Row = Record<string, unknown>;

function valid(value: unknown): asserts value {
  if (!value) throw Error("Invalid configuration");
}

function row(value: unknown, fields?: string[]) {
  valid(value && typeof value === "object" && !Array.isArray(value));
  if (fields) valid(Object.keys(value).every(field => fields.includes(field)));
  return value as Row;
}

function text(value: unknown) {
  valid(typeof value === "string" && value.trim() && value === value.trim() && !/\p{Cc}/u.test(value));
  return value;
}

async function json(path: string) {
  return row(JSON.parse(await readFile(path, "utf8")));
}

function piModel(provider: Row, model: Row) {
  valid(!model["headers"] && !provider["headers"] && !model["baseUrl"] && !model["apiKey"] && !provider["apiKey"]);
  return { baseUrl: provider["baseUrl"], api: model["api"] ?? provider["api"],
    contextWindow: model["contextWindow"], maxTokens: model["maxTokens"] };
}

async function piProfile(dir: string, name: string, id: string, resolveKey: boolean) {
  const sources = row((await json(join(dir, "models.json")))["providers"]);
  valid(Object.hasOwn(sources, name));
  const provider = row(sources[name]);
  const models = provider["models"];
  valid(Array.isArray(models));
  const selected = models.filter(item => row(item)["id"] === id);
  valid(selected.length === 1);
  const model = piModel(provider, row(selected[0]));
  let key: string | undefined;
  if (resolveKey) {
    const auth = await json(join(dir, "auth.json")).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return {};
    });
    if (Object.hasOwn(auth, name)) {
      const entry = row((auth as Row)[name]);
      valid(entry["type"] === "api_key");
      key = text(entry["key"]);
      valid(!key.startsWith("!"));
    }
  }
  return { name, ...model, key };
}

export async function inferenceProfile(source: unknown, env: NodeJS.ProcessEnv, home: string, folder: string) {
  const raw = row(source, ["name", "piProvider", "model", "api", "baseUrl", "apiKeyEnv", "apiKeyFile",
    "maxTokens", "contextWindow", "reasoning", "allowInsecureHttp"]);
  const model = text(raw["model"]);
  const envName = raw["apiKeyEnv"];
  const file = raw["apiKeyFile"];
  valid(envName === undefined || file === undefined);
  const pi = raw["piProvider"] === undefined ? undefined : await piProfile(
    env["PI_CODING_AGENT_DIR"] ?? join(home, ".pi", "agent"), text(raw["piProvider"]), model,
    envName === undefined && file === undefined);
  valid(!pi || raw["baseUrl"] === undefined);
  const apiKey = envName !== undefined ? text(env[text(envName)]) :
    file !== undefined ? text((await readFile(resolve(folder, text(file)), "utf8")).trim()) : pi?.key;
  return validateInference(raw, model, pi, apiKey);
}

function validateInference(raw: Row, model: string, pi?: ReturnType<typeof piModel> & { name: string }, apiKey?: string) {
  const api = raw["api"] ?? pi?.api;
  valid(api === "openai-completions" || api === "openai-responses");
  const baseUrl = text(raw["baseUrl"] ?? pi?.baseUrl);
  const profile: Inference = { name: text(raw["name"] ?? pi?.name ?? new URL(baseUrl).hostname),
    model, baseUrl, api, ...(apiKey && { apiKey }) };
  for (const field of ["maxTokens", "contextWindow"] as const) {
    const value = raw[field] ?? pi?.[field];
    if (value === undefined) continue;
    valid(typeof value === "number" && Number.isSafeInteger(value) && value > 0);
    profile[field] = value;
  }
  valid(!profile.maxTokens || !profile.contextWindow || profile.maxTokens < profile.contextWindow);
  const effort = raw["reasoning"];
  if (effort !== undefined) {
    valid(effort === "minimal" || effort === "low" || effort === "medium" || effort === "high" || effort === "xhigh");
    profile.reasoning = effort;
  }
  const http = raw["allowInsecureHttp"];
  if (http !== undefined) {
    valid(typeof http === "boolean");
    profile.allowInsecureHttp = http;
  }
  return profile;
}

export type Startup = Awaited<ReturnType<typeof loadStartup>>;

export async function loadStartup(path: string, env: NodeJS.ProcessEnv, home: string) {
  const data = row(await json(path), ["inference", "google", "timeZone", "dataDirectory"]);
  const folder = dirname(resolve(path));
  const directory = data["dataDirectory"] === undefined ? join(home, ".local", "share", "mission-control-sam") :
    resolve(folder, text(data["dataDirectory"]));
  const raw = row(data["inference"]);
  const piProvider = raw["piProvider"];
  let google: GoogleClient | undefined;
  if (data["google"] !== undefined) {
    const file = row(data["google"], ["clientFile"]);
    const client = row((await json(resolve(folder, text(file["clientFile"]))))["installed"]);
    google = { clientId: text(client["client_id"]), clientSecret: text(client["client_secret"]) };
  }
  const base = { directory, ...(google && { google }) };
  return {
    ...base,
    matches(provider: string, model: unknown) {
      return piProvider === provider && raw["model"] === model;
    },
    piSelection(fields: Row) {
      const { name: _name, contextWindow: _context, maxTokens: _max,
        reasoning: _effort, allowInsecureHttp: _http, ...identity } = raw;
      return inferenceProfile({ ...identity, ...fields }, env, home, folder);
    },
    async profile(): Promise<SamConfig> {
      const timeZone = new Intl.DateTimeFormat("en", data["timeZone"] === undefined ? {} :
        { timeZone: text(data["timeZone"]) }).resolvedOptions().timeZone;
      const inference = await inferenceProfile(raw, env, home, folder);
      return { ...base, timeZone, inference, ...(typeof piProvider === "string" && { piProvider }) };
    },
  };
}

export async function loadSamConfig(path: string, env = process.env, home = homedir()): Promise<SamConfig> {
  try {
    return await (await loadStartup(path, env, home)).profile();
  } catch {
    throw Error("Check Sam’s configuration, model, credentials and Google desktop client.");
  }
}

export async function piModels(env: NodeJS.ProcessEnv, home: string) {
  const dir = env["PI_CODING_AGENT_DIR"] ?? join(home, ".pi", "agent");
  const sources = row((await json(join(dir, "models.json")))["providers"]);
  const profiles = [];
  for (const [piProvider, entry] of Object.entries(sources)) {
    if (!entry || typeof entry !== "object" || !("models" in entry) || !Array.isArray(entry.models)) continue;
    for (const item of entry.models) {
      try {
        const model = text(row(item)["id"]);
        const profile = validateInference({ allowInsecureHttp: true }, model,
          { ...piModel(row(entry), row(item)), name: text(piProvider) });
        createInference(profile);
        const { baseUrl, api } = profile;
        profiles.push({ piProvider, model, baseUrl, api });
      } catch { /* Unsupported Pi profiles are unavailable to Sam. */ }
    }
  }
  return profiles;
}
