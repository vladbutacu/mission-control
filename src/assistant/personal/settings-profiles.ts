import type { ProviderFields } from "../../shared/assistant-settings.ts";
import { inferenceProfile, type SamConfig, type Startup } from "./config.ts";
import { createInference } from "./inference.ts";

export type Profile = { source: ProviderFields["source"]; config: SamConfig };

export function summary({ source, config }: Profile) {
  const { apiKey, ...fields } = config.inference;
  return { source: config.piProvider ? "pi" as const : source, ...fields, timeZone: config.timeZone,
    ...(config.piProvider && { piProvider: config.piProvider }), credential: !!apiKey };
}

function valid(value: unknown): asserts value {
  if (!value) throw Error("Invalid assistant settings");
}

export function record(input: unknown, fields: string[]) {
  valid(input && typeof input === "object" && !Array.isArray(input) && Object.keys(input).every(key => fields.includes(key)));
  return input as Record<string, unknown>;
}

const allowed = ["source", "name", "piProvider", "model", "api", "baseUrl", "timeZone", "maxTokens",
  "contextWindow", "reasoning", "allowInsecureHttp", "apiKey", "clearKey", "revision"];

export function resolveProfile(directory: string, env: NodeJS.ProcessEnv, home: string, startup?: Startup, configured?: Profile) {
  return async (input: unknown, revision: string | undefined, previous?: Profile): Promise<Profile> => {
    const data = record(input, allowed);
    const { source, timeZone, apiKey, clearKey, piProvider, baseUrl, api, revision: expected, ...fields } = data;
    valid(expected === revision && typeof timeZone === "string" && timeZone.trim());
    const zone = new Intl.DateTimeFormat("en", { timeZone }).resolvedOptions().timeZone;
    valid(typeof baseUrl === "string" && (api === "openai-completions" || api === "openai-responses"));
    valid(typeof fields["model"] === "string" && Object.values(data).every(value => value !== null));
    valid(clearKey === undefined || typeof clearKey === "boolean");
    valid(apiKey === undefined || (typeof apiKey === "string" && /^[!-~]*$/.test(apiKey) && apiKey.length <= 8192));
    valid(!apiKey || !clearKey);
    if (source === "configured") {
      valid(configured && startup && !apiKey && !clearKey);
      const original = summary(configured);
      valid(baseUrl === original.baseUrl && api === original.api && zone === original.timeZone &&
        piProvider === original.piProvider && Object.entries(fields).every(([key, value]) => Reflect.get(original, key) === value));
      const config = await startup.profile();
      valid(config.inference.baseUrl === baseUrl && config.inference.api === api);
      createInference(config.inference);
      return { source, config };
    }
    valid(source === "endpoint" || source === "pi");
    const google = startup?.google;
    const base = { timeZone: zone, directory, ...(google && { google }) };
    if (source === "pi") {
      valid(typeof piProvider === "string" && !apiKey && !clearKey);
      let inference;
      if (startup?.matches(piProvider, fields["model"])) {
        const original = configured?.config.inference;
        valid(!original || (original.baseUrl === baseUrl && original.api === api));
        inference = await startup.piSelection(fields);
      } else {
        inference = await inferenceProfile({ ...fields, piProvider }, env, home, home);
      }
      valid(inference.baseUrl === baseUrl && inference.api === api);
      createInference(inference);
      return { source, config: { ...base, piProvider, inference } };
    }
    valid(piProvider === undefined);
    const inference = await inferenceProfile({ ...fields, api, baseUrl }, env, home, home);
    const prior = previous?.source === "endpoint" && previous.config.inference;
    if (apiKey) inference.apiKey = apiKey;
    else if (!clearKey && prior && prior.apiKey && prior.api === api && prior.baseUrl === baseUrl &&
        prior.name === inference.name && prior.model === inference.model) inference.apiKey = prior.apiKey;
    createInference(inference);
    return { source, config: { ...base, inference } };
  };
}
