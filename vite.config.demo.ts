import { uiAliases } from "./vite.aliases.ts";
import preact from "@preact/preset-vite";
import path from "node:path";
import { defineConfig } from "vite";

// The demo: the real UI plus an in-browser backend (src/ui/demo). Built apart from
// vite.config.client.ts so it can never write into dist/ui, which ships to npm.
const siteBase = (process.env.SITE_BASE ?? "/mission-control/").replace(/\/?$/, "/");

export default defineConfig({
  plugins: [preact()],
  root: "src/ui/demo",
  publicDir: path.resolve(__dirname, "src/ui/public"),
  base: `${siteBase}demo/`,
  resolve: {
    alias: uiAliases({
      "@ui/app/assistant-host.js": path.resolve(__dirname, "src/ui/demo/backend/assistant-host.ts"),
      "@ui/features/assistant/viewer/session.js": path.resolve(__dirname, "src/ui/demo/backend/sam-session.ts"),
    })
  },
  build: {
    outDir: path.resolve(__dirname, "_site/demo"),
    emptyOutDir: true,
    target: "es2022",
    rollupOptions: {
      input: ["index.html", "sam.html"].map(file => path.resolve(__dirname, "src/ui/demo", file)),
      output: {
        manualChunks(id) {
          if (id.includes("node_modules/@xterm")) return "xterm";
          if (id.includes("node_modules/marked")) return "marked";
          if (id.includes("node_modules/preact")) return "preact";
        }
      }
    }
  }
});
