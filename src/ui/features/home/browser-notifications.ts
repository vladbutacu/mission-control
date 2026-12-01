import { forgeReviewIsInactive } from "../../../core/merge-request/review-lifecycle.ts";
import type { HarnessTask } from "@ui/app/types.js";

export type BrowserNotificationPermission = "default" | "granted" | "denied" | "unsupported";
type GrantedPermission = Exclude<BrowserNotificationPermission, "unsupported">;
export type NotificationKind = "plan" | "forge" | "artifact";

export interface NotificationRequest {
  id: string;
  taskId: string;
  kind: NotificationKind;
  title: string;
  body: string;
}

export interface BrowserNotificationEnvironment {
  storage: Pick<Storage, "getItem" | "setItem">;
  getPermission(): BrowserNotificationPermission;
  requestPermission(): Promise<GrantedPermission>;
  isHidden(): boolean;
  show(request: NotificationRequest, onClick: () => void): void;
  focus(): void;
  subscribePermission?(listener: (permission: BrowserNotificationPermission) => void): () => void;
  runExclusive?(key: string, operation: () => Promise<void>): Promise<void>;
}

export interface BrowserNotificationState {
  enabled: boolean;
  permission: BrowserNotificationPermission;
  coordinationAvailable: boolean;
}

export interface BrowserNotificationController {
  enable(): Promise<void>;
  disable(): void;
  sync(tasks: HarnessTask[]): Promise<void>;
  getState(): BrowserNotificationState;
  subscribe(listener: (state: BrowserNotificationState) => void): () => void;
}

const PREFERENCE_KEY = "harness:browser-notifications-enabled";
const DEDUPE_PREFIX = "harness:browser-notification:";

function safelyReadEnabled(storage: BrowserNotificationEnvironment["storage"]): boolean {
  try {
    return storage.getItem(PREFERENCE_KEY) === "1";
  } catch {
    return false;
  }
}

function safelyWriteEnabled(storage: BrowserNotificationEnvironment["storage"], enabled: boolean): void {
  try {
    storage.setItem(PREFERENCE_KEY, enabled ? "1" : "0");
  } catch {
    // Browser storage can be unavailable in private or restricted contexts.
  }
}

export function dispatchNotificationTask(taskId: string): void {
  document.dispatchEvent(new CustomEvent("harness:open-task", { detail: { taskId } }));
}

export function notificationRequestsFor(tasks: HarnessTask[]): NotificationRequest[] {
  const requests: NotificationRequest[] = [];
  for (const task of tasks) {
    const decision = task.workflowRun?.planDecision;
    if (decision?.status === "pending") {
      requests.push({
        id: `${task.id}:plan:${decision.version}`,
        taskId: task.id,
        kind: "plan",
        title: `Plan v${decision.version} needs review`,
        body: task.title
      });
    }

    const forge = task.forgeReview;
    if (forge?.status === "ready" && forge.headRevision && !forgeReviewIsInactive(task)) {
      requests.push({
        id: `${task.id}:forge:${forge.headRevision}`,
        taskId: task.id,
        kind: "forge",
        title: `Pull request #${forge.number} is ready for review`,
        body: task.title
      });
    }

    const artifact = task.artifactHandoff;
    if (task.resolution === "completed" && !task.mergeRequest && artifact?.status === "pending") {
      requests.push({
        id: `${task.id}:artifact:${artifact.version}`,
        taskId: task.id,
        kind: "artifact",
        title: `Deliverable v${artifact.version} needs review`,
        body: task.title
      });
    }
  }
  return requests;
}

export function createBrowserNotificationController(
  environment: BrowserNotificationEnvironment,
  openTask: (taskId: string) => void
): BrowserNotificationController {
  const listeners = new Set<(state: BrowserNotificationState) => void>();
  let permission = environment.getPermission();
  const coordinationAvailable = typeof environment.runExclusive === "function";
  let enabled = safelyReadEnabled(environment.storage) && permission === "granted" && coordinationAvailable;
  if (permission !== "granted") safelyWriteEnabled(environment.storage, false);
  const state = (): BrowserNotificationState => ({ enabled, permission, coordinationAvailable });

  function publish(): void {
    const current = state();
    for (const listener of listeners) listener(current);
  }

  function refreshPermission(): boolean {
    const previousPermission = permission;
    const previousEnabled = enabled;
    permission = environment.getPermission();
    if (permission !== "granted" && enabled) {
      enabled = false;
      safelyWriteEnabled(environment.storage, false);
    }
    return previousPermission !== permission || previousEnabled !== enabled;
  }

  environment.subscribePermission?.((nextPermission) => {
    permission = nextPermission;
    if (permission !== "granted" && enabled) {
      enabled = false;
      safelyWriteEnabled(environment.storage, false);
    }
    publish();
  });

  async function notify(request: NotificationRequest): Promise<void> {
    const key = `${DEDUPE_PREFIX}${encodeURIComponent(request.id)}`;
    const deliver = async () => {
      if (environment.storage.getItem(key)) return;
      environment.storage.setItem(key, "1");
      try {
        environment.show(request, () => {
          environment.focus();
          openTask(request.taskId);
        });
      } catch {
        try {
          environment.storage.setItem(key, "");
        } catch {
          // Keep the notification attempt best-effort if storage is restricted.
        }
      }
    };
    if (!environment.runExclusive) return;
    try {
      await environment.runExclusive(key, deliver);
    } catch {
      // Coordination or storage errors must not break the in-app inbox.
    }
  }

  return {
    async enable() {
      if (!coordinationAvailable) return;
      permission = environment.getPermission();
      if (permission === "default") {
        try {
          permission = await environment.requestPermission();
        } catch {
          permission = environment.getPermission();
        }
      }
      enabled = permission === "granted";
      safelyWriteEnabled(environment.storage, enabled);
      publish();
    },
    disable() {
      enabled = false;
      safelyWriteEnabled(environment.storage, false);
      publish();
    },
    async sync(tasks) {
      if (refreshPermission()) publish();
      if (!coordinationAvailable || !enabled || permission !== "granted" || !environment.isHidden()) return;
      for (const request of notificationRequestsFor(tasks)) await notify(request);
    },
    getState() {
      if (refreshPermission()) publish();
      return state();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }
  };
}

function browserEnvironment(): BrowserNotificationEnvironment {
  let storage: BrowserNotificationEnvironment["storage"] = { getItem: () => null, setItem: () => undefined };
  try {
    if (typeof window !== "undefined") storage = window.localStorage;
  } catch {
    // Restricted origins can throw while exposing localStorage.
  }
  const runExclusive = typeof navigator !== "undefined" && navigator.locks?.request
    ? async (key: string, operation: () => Promise<void>): Promise<void> => {
      await navigator.locks.request(key, operation);
    }
    : undefined;
  return {
    storage,
    getPermission: () => typeof Notification === "undefined" ? "unsupported" : Notification.permission,
    requestPermission: () => typeof Notification === "undefined" ? Promise.resolve("denied" as const) : Notification.requestPermission(),
    isHidden: () => typeof document !== "undefined" && document.hidden,
    show: (request, onClick) => {
      if (typeof Notification === "undefined") return;
      const notification = new Notification(request.title, { body: request.body, tag: request.id });
      notification.onclick = () => {
        notification.close();
        onClick();
      };
    },
    focus: () => { if (typeof window !== "undefined") window.focus(); },
    subscribePermission(listener) {
      let active = true;
      if (typeof navigator === "undefined") return () => undefined;
      let status: PermissionStatus | undefined;
      if (navigator.permissions?.query) {
        void navigator.permissions.query({ name: "notifications" } as Parameters<typeof navigator.permissions.query>[0]).then((result) => {
          if (!active) return;
          status = result;
          status.onchange = () => listener(typeof Notification === "undefined" ? "unsupported" : Notification.permission);
        }).catch(() => undefined);
      }
      return () => {
        active = false;
        if (status) status.onchange = null;
      };
    },
    ...(runExclusive ? { runExclusive } : {})
  };
}

export const browserNotificationController = createBrowserNotificationController(
  browserEnvironment(),
  dispatchNotificationTask
);
