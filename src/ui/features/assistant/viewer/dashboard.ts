import { dashboardOrigin } from "../../../../assistant/service/viewer-origin.js";

function hex(bytes: Uint8Array) {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function dashboardProof(signal: AbortSignal) {
  const options = { signal, cache: "no-store", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer" } as const;
  const response = await fetch("/v1/dashboard", { ...options, mode: "same-origin" });
  if (!response.ok) throw Error("Dashboard unavailable");
  const origin = dashboardOrigin((await response.json()).origin);
  if (!origin || window.parent === window) throw Error("Unexpected dashboard");
  const proof = hex(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(proof));
  signal.throwIfAborted();
  const { port1, port2 } = new MessageChannel();
  let cancel!: () => void;
  try {
    const accepted = await new Promise<boolean>((resolve, reject) => {
      cancel = () => reject(signal.reason);
      signal.addEventListener("abort", cancel, { once: true });
      port1.onmessage = event => resolve(event.data === true);
      window.parent.postMessage({ type: "sam-access", digest: hex(new Uint8Array(digest)) }, origin, [port2]);
    });
    if (!accepted) throw Error("Dashboard unavailable");
    return proof;
  } finally {
    signal.removeEventListener("abort", cancel);
    port1.close();
    port2.close();
  }
}
