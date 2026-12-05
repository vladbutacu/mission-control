import DefaultTheme from "vitepress/theme";
import type { Theme } from "vitepress";
import "./tokens.css";
import "./custom.css";

const KEY = "mc-theme";

export default {
  extends: DefaultTheme,
  enhanceApp({ router, siteData }) {
    if (typeof window === "undefined") return;
    const root = document.documentElement;
    // Links to the home page and the demo leave the docs app: load them as normal pages.
    router.onBeforeRouteChange = (to) => {
      const { pathname } = new URL(to, location.href);
      if (pathname.startsWith(siteData.value.base)) return true;
      location.href = to;
      return false;
    };
    // Share the light/dark choice with the home page.
    let saved: string | null = null;
    try {
      saved = localStorage.getItem(KEY);
    } catch {
      /* storage blocked: keep the default */
    }
    if (saved) root.classList.toggle("dark", saved === "dark");
    new MutationObserver(() => {
      try {
        localStorage.setItem(KEY, root.classList.contains("dark") ? "dark" : "light");
      } catch {
        /* storage blocked */
      }
    }).observe(root, { attributes: true, attributeFilter: ["class"] });
    // The home page search button links here with ?search.
    if (new URLSearchParams(location.search).has("search")) {
      setTimeout(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true })), 300);
    }
  }
} satisfies Theme;
