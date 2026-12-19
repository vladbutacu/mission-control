export type VisualDataset = {
  title: string;
  caption?: string;
  columns: { label: string; kind: "text" | "date" | "number"; unit?: string }[];
  rows: (string | number | null)[][];
  coverage?: ("complete" | "partial" | "unavailable")[];
};

export const activityCatalogId = "urn:mission-control:sam:activity:1";
function exact<K extends string>(input: unknown, ...keys: K[]): input is Record<K, unknown> {
  return !!input && typeof input === "object" && !Array.isArray(input) &&
    Object.keys(input).length === keys.length && keys.every(key => Object.hasOwn(input, key));
}

function label(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && !/\p{Cc}|<\/?[a-z][^>]*>/iu.test(value);
}

function validColumn(value: unknown): value is VisualDataset["columns"][number] {
  return (exact(value, "label", "kind") ||
    (exact(value, "label", "kind", "unit") && label(value.unit))) && label(value.label) &&
    (value.kind === "text" || value.kind === "date" || value.kind === "number");
}

function cell(value: unknown, kind: VisualDataset["columns"][number]["kind"]) {
  if (value === null) return true;
  if (kind === "number") return typeof value === "number" && Number.isFinite(value);
  if (!label(value)) return false;
  return kind === "text" || (/^\d{4}-\d\d-\d\d$/.test(value) && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().startsWith(value));
}

export function visualDataset(value: unknown): value is VisualDataset {
  if (!value || typeof value !== "object") return false;
  const hasCaption = Object.hasOwn(value, "caption");
  const hasCoverage = Object.hasOwn(value, "coverage");
  if (!exact(value, "title", "columns", "rows", ...(hasCaption ? ["caption"] as const : []),
    ...(hasCoverage ? ["coverage"] as const : []))) return false;
  const { columns, rows, coverage } = value;
  if (!label(value.title) || (hasCaption && !label(value.caption)) || !Array.isArray(columns) ||
      !columns.length || !columns.every(validColumn) || !Array.isArray(rows) || !rows.length) return false;
  if (hasCoverage && (!Array.isArray(coverage) || coverage.length !== rows.length ||
      !coverage.every(c => c === "complete" || c === "partial" || c === "unavailable"))) return false;
  return rows.every(row => Array.isArray(row) && row.length === columns.length &&
    columns.every((column, i) => cell(row[i], column.kind)));
}
