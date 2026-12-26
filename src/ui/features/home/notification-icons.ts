import type { NotificationKind } from "./browser-notifications.js";

/** Violet for anything you decide on, amber for a tool warning. Same hues as the queue; the OS may still ignore colour. */
const KIND_STYLE: Record<NotificationKind, { fill: string; glyph: string }> = {
  "job-review": { fill: "#b45309", glyph: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>' },
  plan: { fill: "#6d28d9", glyph: '<path d="M14 3H7a2 2 0 00-2 2v14a2 2 0 002 2h10a2 2 0 002-2V8z"/><path d="M14 3v5h5M9 14l2 2 4-4"/>' },
  artifact: { fill: "#6d28d9", glyph: '<path d="M3 7.5L12 3l9 4.5v9L12 21l-9-4.5z"/><path d="M3 7.5L12 12l9-4.5M12 12v9"/>' },
  forge: { fill: "#6d28d9", glyph: '<circle cx="6" cy="6" r="2.2"/><circle cx="6" cy="18" r="2.2"/><circle cx="18" cy="18" r="2.2"/><path d="M6 8.2v7.6M18 15.8V10a3 3 0 00-3-3h-3"/>' },
  "provider-condition": { fill: "#b45309", glyph: '<path d="M14.7 6.3a4 4 0 005 5L21 13l-8 8a2.8 2.8 0 01-4-4l8-8z"/>' }
};

const cache = new Map<NotificationKind, Promise<string | undefined>>();

/** A 128px PNG data URL for a notification kind, drawn once in the browser. Resolves undefined where canvas is missing. */
export function notificationIcon(kind: NotificationKind): Promise<string | undefined> {
  const hit = cache.get(kind);
  if (hit) return hit;
  const made = new Promise<string | undefined>((resolve) => {
    if (typeof document === "undefined" || typeof Image === "undefined") return resolve(undefined);
    const { fill, glyph } = KIND_STYLE[kind];
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128">` +
      `<rect width="128" height="128" rx="28" fill="${fill}"/>` +
      `<g transform="translate(24 24) scale(3.33)" fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${glyph}</g></svg>`;
    const image = new Image();
    image.onload = () => {
      try {
        const canvas = document.createElement("canvas");
        canvas.width = 128;
        canvas.height = 128;
        canvas.getContext("2d")?.drawImage(image, 0, 0);
        resolve(canvas.toDataURL("image/png"));
      } catch {
        resolve(undefined);
      }
    };
    image.onerror = () => resolve(undefined);
    image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  });
  cache.set(kind, made);
  return made;
}
