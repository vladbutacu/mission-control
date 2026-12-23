export { viewerOrigin, dashboardOrigin } from "../../assistant/service/viewer-origin.js";

export function localDashboard() {
  return window.location.hostname === "127.0.0.1";
}

export function viewerUrl(origin: string) {
  return origin + "/";
}
