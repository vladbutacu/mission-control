/** Only return to an internal dashboard hash route. */
export function updateReturnRoute(value: unknown): string {
  return typeof value === "string" && value.length <= 1024 && /^\/(?:#\/[A-Za-z0-9_/?=&%.,:+~-]*)?$/.test(value)
    ? value : "/";
}
