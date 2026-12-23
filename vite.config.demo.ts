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
    alias: {
      "@ui/app/assistant-host.js": path.resolve(__dirname, "src/ui/demo/backend/assistant-host.ts"),
      "@ui/features/assistant/viewer/session.js": path.resolve(__dirname, "src/ui/demo/backend/sam-session.ts"),
      "@harness/core": path.resolve(__dirname, "src/core"),
      "@ui/app": path.resolve(__dirname, "src/ui/app"),
      "@ui/data": path.resolve(__dirname, "src/ui/data"),
      "@ui/shell": path.resolve(__dirname, "src/ui/shell"),
      "@ui/features": path.resolve(__dirname, "src/ui/features"),
      "@ui/shared": path.resolve(__dirname, "src/ui/shared"),
      "@ui/overlays": path.resolve(__dirname, "src/ui/overlays")
    }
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
