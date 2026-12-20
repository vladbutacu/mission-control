import preact from "@preact/preset-vite";
import { defineConfig } from "vite";
import path from "node:path";

export default defineConfig(({ mode }) => ({
  plugins: [preact()],
  root: mode === "viewer" ? "src/ui/features/assistant/viewer" : "src/ui",
  publicDir: mode === "viewer" ? false : "public",
  resolve: {
    alias: {
      "@harness/core": path.resolve(__dirname, "src/core"),
      "@ui/app": path.resolve(__dirname, "src/ui/app"),
      "@ui/data": path.resolve(__dirname, "src/ui/data"),
      "@ui/shell": path.resolve(__dirname, "src/ui/shell"),
      "@ui/features": path.resolve(__dirname, "src/ui/features"),
      "@ui/shared": path.resolve(__dirname, "src/ui/shared"),
      "@ui/overlays": path.resolve(__dirname, "src/ui/overlays")
    }
  },
  build: mode === "viewer" ? {
    outDir: path.resolve(__dirname, "dist/viewer"),
    emptyOutDir: true,
    rollupOptions: { output: { entryFileNames: "viewer.js", chunkFileNames: "[name].js", assetFileNames: "viewer[extname]" } }
  } : {
    outDir: path.resolve(__dirname, "dist/ui"),
    emptyOutDir: true,
    rollupOptions: {
      output: {
        // Keep heavy optional deps and route modules out of the entry chunk.
        manualChunks(id) {
          if (id.includes("node_modules/@xterm")) return "xterm";
          if (id.includes("node_modules/marked")) return "marked";
          if (id.includes("node_modules/preact")) return "preact";
        }
      },
      onwarn(warning, defaultHandler) {
        if (warning.code === "ILLEGAL_REASSIGNMENT") {
          throw new Error(warning.message);
        }
        defaultHandler(warning);
      }
    }
  },
  server: mode === "viewer" ? {} : {
    port: 5173,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:4827",
        ws: true
      }
    }
  }
}));
