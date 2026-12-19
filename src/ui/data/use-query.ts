import { hashKey, QueryObserver, type QueryObserverOptions } from "@tanstack/query-core";
import { useSyncExternalStore } from "preact/compat";
import { useMemo } from "preact/hooks";
import { queries } from "./queries.js";

export function useQuery<T>(options: QueryObserverOptions<T>, refresh?: number) {
  const observer = useMemo(() => new QueryObserver(queries, options), [hashKey(options.queryKey), refresh]);
  return useSyncExternalStore(observer.subscribe, () => observer.getCurrentResult());
}
