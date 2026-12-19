import { dashboardOrigin } from "../../../../assistant/service/viewer-origin.js";

function hex(bytes: Uint8Array) {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function dashboardProof(signal: AbortSignal) {
  const options = { signal, cache: "no-store", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer" } as const;
  const response = await fetch("/v1/dashboard", { ...options, mode: "same-origin" });
  if (!response.ok) throw Error("Dashboard unavailable");
  const origin = dashboardOrigin((await response.json()).origin);
  if (!origin) throw Error("Unexpected dashboard");
  const proof = hex(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(proof));
  signal.throwIfAborted();
  const access = await fetch(origin + "/api/assistant/access", {
    ...options, method: "POST", headers: { "Content-Type": "text/plain" }, body: hex(new Uint8Array(digest)),
  });
  signal.throwIfAborted();
  if (access.status !== 204) throw Error("Dashboard unavailable");
  return proof;
}
