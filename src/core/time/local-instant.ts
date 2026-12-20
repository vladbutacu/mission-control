export function localInstant(utc: string, zone: string): string {
  const instant = new Date(utc);
  if (!zone || instant.toISOString() !== utc.replace(/(\d\d:\d\d:\d\d)Z$/, "$1.000Z")) throw Error("invalid inference time");
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hourCycle: "h23",
    hour: "2-digit", minute: "2-digit", second: "2-digit", fractionalSecondDigits: 3, timeZoneName: "longOffset",
  });
  const parts = new Map(formatter.formatToParts(instant).map(({ type, value }) => [type, value]));
  const offset = parts.get("timeZoneName")!.slice(3) || "Z";
  const date = `${parts.get("year")}-${parts.get("month")}-${parts.get("day")}`;
  const fraction = utc.includes(".") ? "." + parts.get("fractionalSecond") : "";
  const time = `${parts.get("hour")}:${parts.get("minute")}:${parts.get("second")}${fraction}`;
  const local = `${date}T${time}${offset}`;
  if (Date.parse(local) !== instant.getTime()) throw Error("Local timestamp changed the instant");
  return local;
}
