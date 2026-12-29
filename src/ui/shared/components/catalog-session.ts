import { createContext } from "preact";
import { useContext, useLayoutEffect, useRef, useState } from "preact/hooks";

// Remember navigation state only. Switching sections still unmounts forms and their requests.
export const CatalogSession = createContext<Map<string, unknown> | null>(null);

export function useCatalogState<T>(key: string, initial: T | (() => T), reset = false) {
  const session = useContext(CatalogSession);
  const state = useState<T>(() => {
    if (!reset && session?.has(key)) return session.get(key) as T;
    return typeof initial === "function" ? (initial as () => T)() : initial;
  });
  const [value] = state;
  useLayoutEffect(() => { session?.set(key, value); }, [session, key, value]);
  return state;
}

export function useCatalogRail(section: string, ready = true) {
  const session = useContext(CatalogSession);
  const ref = useRef<HTMLElement>(null);
  const restored = useRef(false);
  useLayoutEffect(() => {
    const rail = ref.current;
    if (!session || !rail || !ready || restored.current) return;
    restored.current = true;
    const key = section + ".scroll";
    const top = session.get(key);
    if (typeof top === "number") rail.scrollTop = top;
    const focus = session.get(section + ".focus");
    if (focus && (document.activeElement === document.body || document.activeElement?.matches(".settings-rail-toggle"))) {
      const match = Array.from(rail.querySelectorAll<HTMLElement>("button.catalog-item, input[type=search]"))
        .find(item => itemKey(item) === focus);
      match?.focus({ preventScroll: true });
    }
  }, [session, section, ready]);
  useLayoutEffect(() => {
    const rail = ref.current;
    if (!session || !rail) return;
    const save = () => session.set(section + ".scroll", rail.scrollTop);
    const remember = (event: FocusEvent) => {
      if (event.target instanceof HTMLElement) session.set(section + ".focus", itemKey(event.target));
    };
    rail.addEventListener("focusin", remember);
    rail.addEventListener("scroll", save);
    return () => {
      rail.removeEventListener("scroll", save);
      rail.removeEventListener("focusin", remember);
    };
  }, [session, section]);
  return ref;
}

function itemKey(item: HTMLElement) {
  return item.dataset["providerId"] ?? item.dataset["workflow"] ?? item.dataset["skill"]
    ?? (item.matches("input[type=search]") ? "search" : undefined);
}
