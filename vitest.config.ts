import path from "node:path";
import os from "node:os";
import { unitFiles } from "./vitest.units.ts";
import { defineConfig } from "vitest/config";

const cpus = typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length;
// CI runners are ~2 vCPU; oversubscribing flakes and slows the suite. Locally use more workers.
const maxWorkers = process.env.CI ? 2 : Math.min(8, Math.max(4, cpus - 1));

const allFiles = ["tests/**/*.test.{ts,tsx}"];
const focused = process.argv.includes("related") || process.argv.some(arg => arg.startsWith("--changed") || /\.test\.tsx?$/.test(arg));
const coverage = process.argv.includes("--coverage");

export function suite(lane: "unit" | "integration" | "all") {
  return defineConfig({
    resolve: {
      alias: {
        "@harness/core": path.resolve(import.meta.dirname, "src/core"),
        "@ui/app": path.resolve(import.meta.dirname, "src/ui/app"),
        "@ui/data": path.resolve(import.meta.dirname, "src/ui/data"),
        "@ui/shell": path.resolve(import.meta.dirname, "src/ui/shell"),
        "@ui/features": path.resolve(import.meta.dirname, "src/ui/features"),
        "@ui/shared": path.resolve(import.meta.dirname, "src/ui/shared"),
        "@ui/overlays": path.resolve(import.meta.dirname, "src/ui/overlays")
      }
    },
    test: {
      environment: "node",
      globals: true,
      testTimeout: 30_000,
      maxWorkers,
      restoreMocks: true,
      globalSetup: ["./tests/agentkit-global-setup.ts"],
      setupFiles: ["./tests/setup.ts"],
      include: lane === "unit" ? unitFiles : allFiles,
      exclude: lane === "integration" ? unitFiles : []
    }
  });
}

export default suite(focused || coverage ? "all" : "unit");
