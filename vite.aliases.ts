import path from "node:path";

// A2UI and the chart catalog share the compatibility API in the pinned Zod release.
export function uiAliases(overrides: Record<string, string> = {}) {
  const aliases = {
    ...overrides,
    "@harness/core": path.resolve(import.meta.dirname, "src/core"),
    "@ui/app": path.resolve(import.meta.dirname, "src/ui/app"),
    "@ui/data": path.resolve(import.meta.dirname, "src/ui/data"),
    "@ui/shell": path.resolve(import.meta.dirname, "src/ui/shell"),
    "@ui/features": path.resolve(import.meta.dirname, "src/ui/features"),
    "@ui/shared": path.resolve(import.meta.dirname, "src/ui/shared"),
    "@ui/overlays": path.resolve(import.meta.dirname, "src/ui/overlays")
  };
  return [
    { find: /^zod$/, replacement: "zod/v3" },
    ...Object.entries(aliases).map(([find, replacement]) => ({ find, replacement })),
  ];
}
