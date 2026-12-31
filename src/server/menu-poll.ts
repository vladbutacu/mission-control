import { readInstallationToken } from "./dashboard-access.ts";

export async function pollMenuAttention(root: string, port: number): Promise<string> {
  let token: string;
  try {
    token = await readInstallationToken(root);
  } catch {
    return "stale";
  }
  let response: Response;
  try {
    response = await fetch(`http://127.0.0.1:${port}/api/menu-attention`, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: "error",
      signal: AbortSignal.timeout(5_000)
    });
  } catch {
    return "offline";
  }
  try {
    if (response.status === 404) return "upgrade";
    if (!response.ok) return "stale";
    const body: unknown = await response.json();
    if (body && typeof body === "object" && "status" in body && typeof body.status === "string" &&
        ["pending", "pending-incomplete", "clear", "stale"].includes(body.status)) return body.status;
    return "stale";
  } catch {
    return "stale";
  }
}
