import type { StateScope } from "@ui/app/scopes.js";
import { includesScope, isStateScope } from "@ui/app/scopes.js";
import { pollActiveTails } from "@ui/features/runs/tail/poll.js";

type StateChangeHandler = (scopes: StateScope[]) => void;
type ConnectionHandler = (connected: boolean) => void;

let source: EventSource | null = null;
let handler: StateChangeHandler | null = null;
let connectionHandler: ConnectionHandler | null = null;
let reconnectTimer: number | null = null;
let reconnectAttempt = 0;
let connected = false;
let hadConnectedOnce = false;

const MAX_RECONNECT_MS = 30_000;

export function onConnectionChange(listener: ConnectionHandler): void {
  connectionHandler = listener;
  listener(connected);
}

function setConnected(next: boolean): void {
  if (connected === next) return;
  connected = next;
  connectionHandler?.(next);
  document.dispatchEvent(
    new CustomEvent("harness:events-status", { detail: { connected: next } })
  );
}

function scheduleReconnect(): void {
  setConnected(false);
  if (reconnectTimer !== null) return;
  const delay = Math.min(MAX_RECONNECT_MS, 1000 * 2 ** reconnectAttempt);
  reconnectAttempt += 1;
  reconnectTimer = window.setTimeout(() => {
    reconnectTimer = null;
    openSource();
  }, delay);
}

function handleStateChanged(event: Event): void {
  let scopes: unknown;
  try {
    scopes = JSON.parse((event as MessageEvent).data)?.scopes;
  } catch {
    return;
  }
  if (!Array.isArray(scopes)) return;
  const valid = scopes.filter(isStateScope);
  if (!valid.length) return;
  if (includesScope(valid, "runs")) pollActiveTails();
  handler?.(valid);
}

function openSource(): void {
  if (source) {
    source.close();
    source = null;
  }

  const next = new EventSource("/api/events");
  source = next;

  next.addEventListener("open", () => {
    if (source !== next) return;
    const wasDisconnected = !connected && (hadConnectedOnce || reconnectAttempt > 0);
    reconnectAttempt = 0;
    setConnected(true);
    hadConnectedOnce = true;
    if (wasDisconnected) handler?.(["all"]);
  });

  next.addEventListener("state-changed", (event) => {
    if (source === next) handleStateChanged(event);
  });

  next.addEventListener("error", () => {
    if (source !== next) return;
    next.close();
    source = null;
    scheduleReconnect();
  });
}

export function connectStateEvents(onChange: StateChangeHandler): void {
  handler = onChange;
  if (source) return;
  openSource();
}