// Only the static demo serves both viewer frames from the dashboard's own origin.
export function localDashboard() { return true; }

export function viewerOrigin(value: unknown) {
  return value === location.origin ? location.origin : null;
}

export function dashboardOrigin(value: unknown) { return viewerOrigin(value); }

export function viewerUrl() {
  return new URL("sam.html", location.href).href;
}
