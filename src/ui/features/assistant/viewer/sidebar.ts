import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { dashboardOrigin } from "../../../../assistant/service/viewer-origin.js";
import type { Chat } from "./private-chat.js";

export function sidebarCommand(event: MessageEvent, dashboard: string): string | null {
  if (event.source !== window.parent || event.origin !== dashboardOrigin(dashboard)) return null;
  const { type, action } = event.data ?? {};
  return type === "sam-navigate" && typeof action === "string" &&
    (/^(today|new|blank|chats|inbox|memory|schedule)$/.test(action) || /^(?:review-delete:)?[a-f0-9-]{36}$/.test(action)) ? action : null;
}

type Navigation = {
  chat: Chat; dashboard: string; selected: string;
  onNavigate: (action: string) => void;
};

export function useSidebar({ chat, dashboard, selected, onNavigate }: Navigation) {
  const [collapsed, setCollapsed] = useState(true);
  const latest = useRef({ chat, onNavigate });
  latest.current = { chat, onNavigate };
  useLayoutEffect(() => {
    const origin = dashboardOrigin(dashboard);
    if (!origin || window.parent === window) return;
    function receive(event: MessageEvent) {
      if (event.source === window.parent && event.origin === origin && event.data?.type === "sam-layout") {
        setCollapsed(event.data.collapsed === true);
        return;
      }
      const action = sidebarCommand(event, dashboard);
      if (!action) return;
      const { chat, onNavigate } = latest.current;
      if (action.length === 36 && action !== chat.id && !chat.conversations?.some(row => row.id === action)) return onNavigate("chats");
      onNavigate(action);
    }
    window.addEventListener("message", receive);
    window.parent.postMessage({ type: "sam-ready" }, origin);
    return () => {
      window.removeEventListener("message", receive);
      window.parent.postMessage({ type: "sam-away" }, origin);
    };
  }, [dashboard]);
  useLayoutEffect(() => {
    const origin = dashboardOrigin(dashboard);
    if (origin && window.parent !== window) window.parent.postMessage({ type: "sam-selected", selected }, origin);
  }, [dashboard, selected]);
  return collapsed;
}
