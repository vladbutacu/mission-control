import { QueryClient } from "@tanstack/query-core";

export const queries = new QueryClient({
  defaultOptions: { queries: { retry: false, gcTime: 5 * 60_000 } },
});
