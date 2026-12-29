export type SlackIdentity = { workspaceId: string; workspace: string; userId: string; user: string };
export type SlackMessage = { ts: string; user: string; text: string; thread_ts?: string; reply_count?: number; subtype?: string; deleted_ts?: string; message?: SlackMessage; previous_message?: SlackMessage };
export type SlackSearchMatch = SlackMessage & { channel: { id?: unknown; name?: unknown }; permalink?: string };
export type SlackSearchPage = { items: SlackSearchMatch[]; pageCount: number; total: number };
export type SlackClient = ReturnType<typeof createSlackClient>;

export function createSlackClient(fetcher: typeof fetch = fetch) {
  async function call<T>(token: string, method: string, values: Record<string, string | number | undefined> = {}, signal?: AbortSignal): Promise<{ data: T; retryAfter?: number }> {
    if (!/^[\x21-\x7e]{8,4096}$/.test(token) || !/^(auth\.test|conversations\.(list|replies)|search\.messages)$/.test(method)) throw Error("Slack request unavailable");
    const response = await fetcher(`https://slack.com/api/${method}`, {
      method: "POST", redirect: "error", signal: signal ?? AbortSignal.timeout(15000),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(Object.entries(values).filter(([, value]) => value !== undefined).map(([key, value]) => [key, String(value)])),
    });
    const retryAfter = Number(response.headers.get("retry-after")) || undefined;
    if (response.status === 429) throw Object.assign(Error("Slack rate limited the request"), { retryAfter });
    if (!response.ok) throw Error("Slack request failed");
    let body: Record<string, unknown>;
    try { body = await response.json() as Record<string, unknown>; } catch { throw Error("Slack response was invalid"); }
    if (body["ok"] !== true) {
      const code = body["error"];
      if (method === "conversations.replies" && code === "thread_not_found") return { data: { messages: [] } as T };
      if (code === "not_in_channel" || code === "channel_not_found") throw Error("Slack channel access changed");
      if (code === "invalid_auth" || code === "token_revoked") throw Error("Slack authorization was revoked");
      if (code === "missing_scope") throw Error(method === "search.messages" ? "Slack direct-mention search requires search:read" : "Slack read scope is missing");
      throw Error("Slack request was not accepted");
    }
    return { data: body as T, ...(retryAfter && { retryAfter }) };
  }
  async function identity(token: string): Promise<SlackIdentity> {
    const { data } = await call<{ team_id?: unknown; team?: unknown; user_id?: unknown; user?: unknown }>(token, "auth.test");
    if (![data.team_id, data.team, data.user_id, data.user].every(value => typeof value === "string" && value.length > 0)) throw Error("Slack identity was incomplete");
    return { workspaceId: data.team_id as string, workspace: data.team as string, userId: data.user_id as string, user: data.user as string };
  }
  async function channels(token: string): Promise<{ id: string; name: string; private: boolean }[]> {
    const result: { id: string; name: string; private: boolean }[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const { data } = await call<{ channels?: { id?: unknown; name?: unknown; is_private?: unknown; is_archived?: unknown }[]; response_metadata?: { next_cursor?: unknown } }>(token,
        "conversations.list", { types: "public_channel,private_channel", limit: 200, cursor });
      if (!Array.isArray(data.channels)) throw Error("Slack channel list was invalid");
      for (const item of data.channels) if (typeof item.id === "string" && typeof item.name === "string" && item.is_archived !== true)
        result.push({ id: item.id, name: item.name, private: item.is_private === true });
      const next = data.response_metadata?.next_cursor;
      cursor = typeof next === "string" && next ? next : undefined;
      if (!cursor) return result;
    }
    throw Error("Slack channel list is incomplete");
  }
  async function searchMentions(token: string, channel: { id: string; name: string }, userId: string, enrolledAt: string, page = 1, signal?: AbortSignal): Promise<SlackSearchPage> {
    if (!/^[a-z0-9_-]{1,80}$/.test(channel.name) || !/^[A-Z0-9]+$/.test(userId) || !Number.isInteger(page) || page < 1 || page > 100)
      throw Error("Slack search is unavailable");
    const after = new Date(Number(enrolledAt) * 1000).toISOString().slice(0, 10);
    const { data } = await call<{ messages?: { matches?: SlackSearchMatch[]; pagination?: { page_count?: unknown; total_count?: unknown } } }>(token,
      "search.messages", { query: `in:${channel.name} <@${userId}> after:${after}`, count: 100, page, sort: "timestamp", sort_dir: "desc" }, signal);
    const matches = data.messages?.matches;
    if (!Array.isArray(matches)) throw Error("Slack search was invalid");
    const pageCount = Number(data.messages?.pagination?.page_count ?? 1);
    const total = Number(data.messages?.pagination?.total_count ?? matches.length);
    if (!Number.isInteger(pageCount) || pageCount < 1 || pageCount > 100 || !Number.isFinite(total)) throw Error("Slack search pagination was invalid");
    return { items: matches, pageCount, total };
  }
  async function replies(token: string, channel: string, thread: string, signal?: AbortSignal): Promise<SlackMessage[]> {
    const { data } = await call<{ messages?: SlackMessage[]; has_more?: unknown; response_metadata?: { next_cursor?: unknown } }>(token,
      "conversations.replies", { channel, ts: thread, limit: 100 }, signal);
    if (!Array.isArray(data.messages) || data.has_more === true || data.response_metadata?.next_cursor) throw Error("Slack thread is incomplete");
    return data.messages;
  }
  return { identity, channels, searchMentions, replies };
}
