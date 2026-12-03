import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { icon } from "@ui/shell/icons.js";

/**
 * Shared catalog behavior for Skills, Connectors and Workflows: a search box
 * with a clear action, an empty state that names what was searched, a polite
 * status region, and a detail loader that ignores late responses.
 */

export function CatalogSearch({
  label,
  placeholder,
  value,
  onInput,
  id,
  scope,
  children
}: {
  label: string;
  placeholder: string;
  value: string;
  onInput: (value: string) => void;
  id?: string;
  /** Always-visible line saying what the search covers, linked with aria-describedby. */
  scope?: string;
  /** Extra controls under the scope line, e.g. a search-option checkbox. */
  children?: ComponentChildren;
}) {
  const input = useRef<HTMLInputElement>(null);
  const scopeId = useRef(`catalog-scope-${Math.random().toString(36).slice(2, 9)}`).current;
  const clear = () => {
    onInput("");
    input.current?.focus();
  };
  return (
    <div class="catalog-search-block">
    <div class="catalog-search">
      <span class="catalog-search-ico" dangerouslySetInnerHTML={{ __html: icon("search", 14) }} />
      <input
        ref={input}
        class="input"
        {...(id ? { id } : {})}
        type="text"
        autocomplete="off"
        aria-label={label}
        aria-describedby={scope ? scopeId : undefined}
        placeholder={placeholder}
        value={value}
        onInput={(e) => onInput((e.currentTarget as HTMLInputElement).value)}
        onKeyDown={(e) => {
          if (e.key === "Escape" && value) {
            e.preventDefault();
            clear();
          }
        }}
      />
      {value ? (
        <button type="button" class="catalog-search-clear" aria-label="Clear search" onClick={clear}>
          <span dangerouslySetInnerHTML={{ __html: icon("x", 14) }} />
        </button>
      ) : null}
    </div>
      {scope ? (
        <p class="catalog-search-scope" id={scopeId}>
          {scope}
        </p>
      ) : null}
      {children}
    </div>
  );
}

/** List column head: "<title> · <count>" (or "N of M shown"), plus at most one secondary action. */
export function CatalogListHead({
  title,
  total,
  shown,
  actions,
  children
}: {
  title: string;
  total: number;
  shown?: number;
  actions?: ComponentChildren;
  /** A line under the head, e.g. connector health. */
  children?: ComponentChildren;
}) {
  return (
    <div class="catalog-list-head">
      <div class="catalog-list-head-row">
        <h2 class="catalog-list-title">
          {title}
          <span class="catalog-list-count">
            {" · "}
            {shown !== undefined && shown !== total ? `${shown} of ${total} shown` : total}
          </span>
        </h2>
        {actions ? <div class="catalog-list-actions">{actions}</div> : null}
      </div>
      {children}
    </div>
  );
}

/** Failed-load notice with the server's message and an in-place Retry. */
export function CatalogNotice({
  title,
  message,
  onRetry
}: {
  title: string;
  message?: string | null;
  onRetry: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Bring the notice into view inside a bounded scroll region; focus stays where it was.
    const el = ref.current;
    if (el?.offsetParent) el.scrollIntoView?.({ block: "nearest" });
  }, []);
  return (
    <div class="catalog-notice" ref={ref}>
      <div class="catalog-notice-text">
        <p class="catalog-notice-title">{title}</p>
        {message ? <p class="catalog-notice-detail">{message}</p> : null}
      </div>
      <button type="button" class="btn btn-sm" onClick={onRetry}>
        Retry
      </button>
    </div>
  );
}

export function CatalogEmpty({
  noun,
  query,
  searched,
  onClear
}: {
  noun: string;
  query: string;
  /** What the search looks at, e.g. "skill names and descriptions, and kernel section names". */
  searched: string;
  onClear: () => void;
}) {
  return (
    <div class="catalog-empty">
      <p>
        No {noun} match “{query}”.
      </p>
      <p class="catalog-empty-scope">Searched {searched}.</p>
      <button
        type="button"
        class="btn btn-sm"
        onClick={(e) => {
          onClear();
          e.currentTarget.closest(".catalog-rail")?.querySelector("input")?.focus();
        }}
      >
        Clear filter
      </button>
    </div>
  );
}

/** Always mounted so screen readers register the region before its text changes. */
export function CatalogStatus({ message }: { message: string }) {
  return (
    <div class="catalog-status" role="status" aria-live="polite" aria-atomic="true">
      {message}
    </div>
  );
}

type LoadResult<T> = { key: string; attempt: number; status: "ready" | "error"; data: T | null; error?: string };

/** A stored result counts only while it belongs to the current key and attempt. */
export function currentLoadResult<T>(
  result: LoadResult<T> | null,
  key: string | null,
  attempt: number
): LoadResult<T> | null {
  return key !== null && result?.key === key && result.attempt === attempt ? result : null;
}

/** Runs one load and reports its outcome unless the returned cancel was called first. */
export function startLoad<T>(
  key: string,
  load: (key: string) => Promise<T | null | undefined>,
  settle: (status: "ready" | "error", data: T | null, error?: string) => void
): () => void {
  let cancelled = false;
  const done = (status: "ready" | "error", data: T | null, error?: string) => {
    if (!cancelled) settle(status, data, error);
  };
  load(key)
    .then((data) => (data ? done("ready", data) : done("error", null, "The server returned nothing.")))
    .catch((err: unknown) => done("error", null, err instanceof Error ? err.message : String(err)));
  return () => {
    cancelled = true;
  };
}

export type GuardedLoad<T> = {
  status: "idle" | "loading" | "ready" | "error";
  data: T | null;
  /** The failure message (usually the server's) while status is "error". */
  error: string | null;
  retry: () => void;
  setData: (data: T) => void;
};

/**
 * Loads one record per key. A response only counts while its key and attempt
 * are still current, so a late reply for A can never show over B, and retry
 * re-requests the same key without touching the caller's query or selection.
 */
export function useGuardedLoad<T>(
  key: string | null,
  load: (key: string) => Promise<T | null | undefined>
): GuardedLoad<T> {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<LoadResult<T> | null>(null);
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    if (key === null) return;
    return startLoad(key, loadRef.current, (status, data, error) =>
      setResult({ key, attempt, status, data, ...(error ? { error } : {}) })
    );
  }, [key, attempt]);

  const current = currentLoadResult(result, key, attempt);
  return {
    status: key === null ? "idle" : (current?.status ?? "loading"),
    data: current?.data ?? null,
    error: current?.status === "error" ? (current.error ?? null) : null,
    retry: () => setAttempt((n) => n + 1),
    setData: (data) => {
      if (key !== null) setResult({ key, attempt, status: "ready", data });
    }
  };
}
