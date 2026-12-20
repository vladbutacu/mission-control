import type { AppState } from "@ui/app/types.js";
import type { UIState } from "@ui/app/state.js";
import { scopedDomains, type StateScope } from "@ui/app/scopes.js";
import { api } from "./api.js";
import { queries } from "./queries.js";
import { routeDomains } from "./route-state.js";
import { domainsOverlap, readStatePages } from "./state-pages.js";

type Patch = (state: AppState) => AppState;

const applied = new WeakSet<Patch>();

async function preferences(signal: AbortSignal): Promise<Patch> {
  const data = await api<Pick<AppState, "root" | "settings">>("/api/state/preferences", { signal });
  if (!data?.settings || !data.root) throw Error("Missing preferences");
  const { root, settings } = data;
  return state => ({ ...state, root, settings, activityThresholds: settings.activityThresholds });
}

export function invalidateDestinations(scopes: StateScope[]) {
  const domains = scopedDomains(scopes);
  void queries.invalidateQueries({ queryKey: ["destination"], predicate: ({ queryKey }) =>
    scopes.includes("all") || domainsOverlap(scopedDomains(queryKey.slice(1) as StateScope[]), domains) });
  if (scopes.includes("all") || domains.includes("settings") || domains.includes("connectors")) {
    void queries.invalidateQueries({ queryKey: ["settings"] });
  }
}

export function destination(ui: UIState, request: AbortSignal) {
  const domains = routeDomains(ui);
  const basic = ui.view === "settings" && ["appearance", "workspace", "about"].includes(ui.settingsSection);
  if (!basic && !domains.length) return { ready: true, update: Promise.resolve(null) };
  const queryKey = basic ? ["destination", "settings", "preferences"] : ["destination", ...domains];
  const previous = queries.getQueryData<Patch>(queryKey);
  const update = queries.fetchQuery({
    queryKey,
    staleTime: 30_000,
    queryFn: async ({ signal }): Promise<Patch> => {
      const timeout = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
      if (basic) return preferences(timeout);
      const merge = await readStatePages(domains, timeout, !ui.data?.workflows);
      return state => merge(state, domains);
    }
  });
  const cancel = () => { void queries.cancelQueries({ queryKey, exact: true }); };
  request.addEventListener("abort", cancel, { once: true });
  return {
    ready: !!previous && applied.has(previous),
    // The live state also receives scoped updates and local edits. Never replay a cached patch over them.
    update: update.then(patch => applied.has(patch) ? null : (state: AppState) => {
      const next = patch(state);
      applied.add(patch);
      return next;
    })
      .finally(() => request.removeEventListener("abort", cancel))
  };
}
