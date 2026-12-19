import { randomUUID } from "node:crypto";
import { createActivitySurface, visualComponents, visualDataset,
  type ActivitySurface, type VisualDataset } from "../../shared/assistant-visual.ts";
import type { DailyCounts } from "../../shared/assistant-activity.ts";
import type { activityTurn } from "./activity.ts";
import type { ReadTool } from "./inference.ts";

function daily(data: DailyCounts): VisualDataset {
  const format = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeZone: "UTC" });
  const first = format.format(new Date(data.from));
  const last = format.format(new Date(data.through));
  return {
    title: data.unit === "messages" ? "Received emails" : "Calendar events",
    caption: (first === last ? first : first + " to " + last) + " · " + data.timeZone,
    columns: [{ label: "Day", kind: "date" }, { label: data.unit === "messages" ? "Messages" : "Events", kind: "number" }],
    rows: data.days.map(day => [day.date, day.value]),
    coverage: data.days.map(day => day.coverage),
  };
}

function dateLabels(series: VisualDataset, x: unknown) {
  if (typeof x !== "number" || series.columns[x]?.kind !== "date") return "value";
  if (series.rows.length > 7) return "date";
  const days = series.rows.map(row => Date.parse(String(row[x])));
  return Math.max(...days) - Math.min(...days) < 7 * 86400000 ? "weekday" : "date";
}

function surface(series: VisualDataset, args: Record<string, unknown>): ActivitySurface | undefined {
  const table = args["component"] === "DataTable";
  const x = args["xAxis"] ?? 0;
  const measures = series.columns.flatMap((column, i) => i !== x && column.kind === "number" ? [i] : []);
  const multi = !table && args["component"] !== "PieChart" && args["yAxis"] === undefined && measures.length > 1;
  const axes = args["yAxes"] ?? (multi ? measures : undefined);
  const y = args["yAxis"] ?? (table ? 0 : Array.isArray(axes) ? axes[0] : measures[0]);
  const format = table ? "value" : dateLabels(series, x);
  return createActivitySurface({
    id: "root", component: args["component"], xAxis: x, yAxis: y, series,
    ...(axes !== undefined && { yAxes: axes }),
    ...(args["legend"] !== undefined && { legend: args["legend"] }),
    ...(args["colors"] !== undefined && { colors: args["colors"] }),
    labels: args["labels"] === "weekday" && format === "date" ? format : args["labels"] ?? format,
    orientation: args["orientation"] ?? "vertical",
  });
}

const text = { type: "string" };
const index = { type: "integer", minimum: 0 };
const properties = {
  resultRef: { ...text, description: "The resultRef returned by a data tool this turn." },
  component: { ...text, enum: visualComponents },
  xAxis: { ...index, description: "Column index for numeric values, dates or categories. Defaults to 0." },
  yAxis: { ...index, description: "Select a single numeric measure by column index. A pie uses one nonnegative measure." },
  yAxes: { type: "array", items: index, minItems: 1, uniqueItems: true,
    description: "Choose numeric measures in display order instead of yAxis. Defaults to all numeric columns except xAxis for Cartesian charts." },
  legend: { type: "boolean", description: "Show or hide the legend." },
  colors: { type: "array", items: { ...text, pattern: "^#[0-9a-fA-F]{6}$" }, minItems: 1,
    description: "Optional palette of #RRGGBB colors for series or pie slices." },
  orientation: { ...text, enum: ["vertical", "horizontal"], description: "Horizontal is available for bars." },
  labels: { ...text, enum: ["weekday", "date", "value"], description: "Use weekday or date only for dates." },
};

function visibleAnswer(text: string) {
  function directive(source: string) {
    try {
      const parsed = JSON.parse(source);
      return [parsed].flat().some(row => !!row && typeof row === "object" &&
        ["createSurface", "updateComponents", "updateDataModel", "deleteSurface", "resultRef"].some(key => Object.hasOwn(row, key)));
    } catch { return false; }
  }
  const source = text.replace(/```(a2ui|json)?\s*\n([\s\S]*?)```/gi, (whole: string, type: string, body: string) =>
    type?.toLowerCase() === "a2ui" || directive(body) ? "" : whole);
  const starts: number[] = [];
  const omitted: { start: number; end: number }[] = [];
  let quoted = false;
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (quoted) {
      if (c === "\\") i++;
      else if (c === '"') quoted = false;
    } else if (c === "{" || c === "[") {
      starts.push(i);
    } else if (starts.length && c === '"') quoted = true;
    else if (c === "}" || c === "]") {
      const start = starts.pop();
      if (start === undefined || !directive(source.slice(start, i + 1))) continue;
      while ((omitted.at(-1)?.start ?? -1) > start) omitted.pop();
      omitted.push({ start, end: i + 1 });
    }
  }
  let answer = "", copied = 0;
  for (const { start, end } of omitted) {
    answer += source.slice(copied, start);
    copied = end;
  }
  return (answer + source.slice(copied)).trim();
}

export function presentations(counts: ReturnType<typeof activityTurn>) {
  const prepared = new Map<string, VisualDataset>();
  type Selection = { visual?: ActivitySurface; fallback?: VisualDataset };
  const conversation: Selection = {};
  const reader: Selection = {};
  const selected = () => counts.used() ? reader : conversation;
  const useReader = { error: "Use the resultRef from the reader for this reply." };
  const prepare: ReadTool = {
    name: "prepare_visual_data",
    description: "Structure a table from the conversation or an illustrative example. Use a reader's resultRef directly for connected data. Give columns meaningful labels and optional units. Use numbers for quantities, YYYY-MM-DD for dates and null for gaps. Keep columns in row order.",
    parameters: { type: "object", additionalProperties: false, required: ["title", "columns", "rows", "origin"],
      properties: { title: text, origin: { ...text, enum: ["conversation", "illustration"] },
        columns: { type: "array", items: { type: "object", additionalProperties: false, required: ["label", "kind"],
          properties: { label: text, kind: { ...text, enum: ["text", "date", "number"] }, unit: text } } },
        rows: { type: "array", items: { type: "array", items: { anyOf: [text, { type: "number" }, { type: "null" }] } } },
      } },
    async execute(input, signal) {
      signal.throwIfAborted();
      if (counts.used()) return useReader;
      if (!input || typeof input !== "object" || !("origin" in input)) return { error: "Missing data origin." };
      const { origin, ...fields } = input;
      if ((origin !== "conversation" && origin !== "illustration") || Object.keys(fields).length !== 3 ||
        !visualDataset(fields)) return { error: "Use plain labels and rows matching the column types." };
      const data = structuredClone({ ...fields, caption: origin === "illustration" ? "Illustrative data" : "From this chat" });
      const resultRef = randomUUID();
      prepared.set(resultRef, data);
      return { resultRef, columns: data.columns, rowCount: data.rows.length };
    },
  };
  const present: ReadTool = {
    name: "present_data",
    description: "Show one chart or table in this reply. Use a current resultRef. Column indices start at zero. Labels and units come from the dataset. Omit axes for a table. Finish with a short English answer.",
    parameters: { type: "object", properties, additionalProperties: false, required: ["resultRef", "component"] },
    async execute(input, signal) {
      signal.throwIfAborted();
      if (!input || typeof input !== "object" || !("resultRef" in input) || typeof input.resultRef !== "string" ||
          Object.keys(input).some(key => !Object.hasOwn(properties, key))) return { error: "Invalid presentation." };
      const verified = counts.resolve(input.resultRef);
      if (!verified && counts.used()) return useReader;
      const data = verified ? daily(verified) : prepared.get(input.resultRef);
      if (!data) return { error: "Choose a result from this turn." };
      const value = surface(data, input);
      if (!value) {
        const selection = selected();
        delete selection.visual;
        selection.fallback = data;
        return { error: "Choose a supported view and valid columns. A table is available." };
      }
      selected().visual = value;
      return { status: "Ready", title: data.title };
    },
  };
  return {
    tools: [prepare, present],
    finish(text: string, readSource = false) {
      const { visual, fallback } = selected();
      const display = visual ?? (fallback && surface(fallback, { component: "DataTable" }));
      const answer = visibleAnswer(text) || display?.createSurface.components[0].series.title || "I couldn’t display that visual.";
      if (!display && !counts.used() && !readSource) return answer;
      return { answer, activity: counts.used() || (readSource && !!display),
        ...(readSource && { sourceRead: true as const }), ...(display && { visual: display }) };
    },
  };
}
