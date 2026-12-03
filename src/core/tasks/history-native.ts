import { existsSync } from "node:fs";
import { createRequire } from "node:module";

/**
 * In-process native history page scan (crates/mc-native, napi-rs). Off by default.
 * Every failure returns null after one log line, and the caller answers with the TypeScript scan.
 * Turn on with MC_NATIVE_HISTORY=1 and point MC_NATIVE_HISTORY_PATH at the built .node file
 * (`npm run native:build` writes target/native/mc-native.node). The history-index lock stays in
 * TypeScript: the caller holds it while the native scan reads the segment files.
 */

/** Must equal API_VERSION in crates/mc-native/src/lib.rs. */
export const NATIVE_API_VERSION = 1;

export interface NativeHistoryRequest {
  root: string;
  segments: Array<{ file: string; first: NativeKey; last: NativeKey }>;
  cursor?: NativeKey;
  pageSize: number;
  maxSegments: number;
  filters: Record<string, string | string[] | undefined>;
}
export interface NativeKey { eventTime: string; id: string }
export interface NativeHistoryPage { entries: unknown[]; next: NativeKey | null }

interface Binding {
  apiVersion(): number;
  target(): string;
  historyPage(request: string): string;
}

export interface NativeLoaderDeps {
  env: Record<string, string | undefined>;
  platform: string;
  arch: string;
  exists(file: string): boolean;
  load(file: string): unknown;
  log(line: string): void;
}

/** After this many call errors in a row the process stops calling native. */
const MAX_CONSECUTIVE_CALL_ERRORS = 3;

const RUST_OS: Record<string, string> = { darwin: "macos", win32: "windows" };
const RUST_ARCH: Record<string, string> = { x64: "x86_64", arm64: "aarch64" };

function isBinding(value: unknown): value is Binding {
  const binding = value as Partial<Binding> | null;
  return typeof binding?.apiVersion === "function" && typeof binding.target === "function" && typeof binding.historyPage === "function";
}

function isPage(value: unknown): value is NativeHistoryPage {
  const page = value as Partial<NativeHistoryPage> | null;
  const next = page?.next as Partial<NativeKey> | null | undefined;
  return Array.isArray(page?.entries) && (next === null || (typeof next?.eventTime === "string" && typeof next.id === "string"));
}

/** Resolve the binding once, or say why not. Never throws. */
function loadBinding(deps: NativeLoaderDeps): { binding: Binding } | { reason: string } {
  const file = deps.env["MC_NATIVE_HISTORY_PATH"];
  if (!file || !deps.exists(file)) return { reason: `module missing (MC_NATIVE_HISTORY_PATH=${file ?? "unset"})` };
  let loaded: unknown;
  try {
    loaded = deps.load(file);
  } catch (error) {
    return { reason: `load error: ${(error as Error).message}` };
  }
  if (!isBinding(loaded)) return { reason: "glue/binary mismatch: exports are missing" };
  try {
    const version = loaded.apiVersion();
    if (version !== NATIVE_API_VERSION) return { reason: `glue/binary version mismatch: binary ${version}, glue ${NATIVE_API_VERSION}` };
    const expected = `${RUST_OS[deps.platform] ?? deps.platform}-${RUST_ARCH[deps.arch] ?? deps.arch}`;
    const target = loaded.target();
    if (target !== expected) return { reason: `wrong platform: binary ${target}, process ${expected}` };
  } catch (error) {
    return { reason: `load error: ${(error as Error).message}` };
  }
  return { binding: loaded };
}

/** The flag is read on every call; the binding is loaded once and a failure to load is final. */
export function createNativeHistory(deps: NativeLoaderDeps): { page(request: NativeHistoryRequest): NativeHistoryPage | null } {
  let state: ReturnType<typeof loadBinding> | undefined;
  let consecutiveErrors = 0;
  return {
    page(request) {
      if (deps.env["MC_NATIVE_HISTORY"] !== "1") return null;
      if (!state) {
        state = loadBinding(deps);
        if ("reason" in state) deps.log(`mc-native: history scan falls back to TypeScript: ${state.reason}`);
      }
      if ("reason" in state) return null;
      try {
        const page: unknown = JSON.parse(state.binding.historyPage(JSON.stringify(request)));
        if (isPage(page)) {
          consecutiveErrors = 0;
          return page;
        }
        deps.log("mc-native: history scan falls back to TypeScript: call returned an unexpected shape");
      } catch (error) {
        deps.log(`mc-native: history scan falls back to TypeScript: call error: ${(error as Error).message}`);
      }
      if (++consecutiveErrors >= MAX_CONSECUTIVE_CALL_ERRORS) {
        state = { reason: `${consecutiveErrors} call errors in a row` };
        deps.log(`mc-native: history scan disabled for this process after ${consecutiveErrors} call errors in a row`);
      }
      return null;
    }
  };
}

const requireFile = createRequire(import.meta.url);
const nativeHistory = createNativeHistory({
  get env() { return process.env; },
  platform: process.platform,
  arch: process.arch,
  exists: existsSync,
  load: (file) => requireFile(file),
  log: (line) => console.warn(line)
});

/** One native call per page, or null when the caller must use the TypeScript scan. */
export function queryHistoryNative(request: NativeHistoryRequest): NativeHistoryPage | null {
  return nativeHistory.page(request);
}
