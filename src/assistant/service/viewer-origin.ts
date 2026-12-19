export function viewerOrigin(value: string | null | undefined): string | null {
  const match = /^http:\/\/\[::1\]:([1-9]\d{0,4})$/.exec(value ?? "");
  return match && Number(match[1]) <= 65535 && Number(match[1]) !== 80 ? match[0] : null;
}

export function dashboardOrigin(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(value);
  return match && Number(match[1]) <= 65535 && Number(match[1]) !== 80 ? match[0] : null;
}
