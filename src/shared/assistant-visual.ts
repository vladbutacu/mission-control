import { Catalog, CreateSurfaceMessageSchema, MessageProcessor, STRICT_VALIDATION, type CreateSurfaceMessage } from "@a2ui/web_core/v1_0";
import { z } from "zod";

import { activityCatalogId, visualDataset, type VisualDataset } from "./visual-dataset.ts";
export { activityCatalogId, visualDataset, type VisualDataset };

export const visualComponents = ["BarChart", "LineChart", "AreaChart", "ScatterChart", "PieChart", "DataTable"] as const;
export type ActivityComponent = {
  id: "root";
  component: typeof visualComponents[number];
} & z.infer<typeof properties>;

export type ActivitySurface = CreateSurfaceMessage & {
  createSurface: { catalogId: typeof activityCatalogId; components: [ActivityComponent] };
};

const index = z.number().int().nonnegative();
const properties = z.object({
  xAxis: index,
  yAxis: index,
  yAxes: z.array(index).min(1).optional(),
  legend: z.boolean().optional(),
  colors: z.array(z.string().regex(/^#[0-9a-f]{6}$/i)).min(1).optional(),
  labels: z.enum(["weekday", "date", "value"]),
  orientation: z.enum(["horizontal", "vertical"]),
  series: z.custom<VisualDataset>(visualDataset),
}).strict();

const catalog = new Catalog(activityCatalogId, "1.0", visualComponents.map(name => ({ name, schema: properties })));
const componentSchema = properties.extend({ id: z.literal("root"), component: z.enum(visualComponents) });
const message = CreateSurfaceMessageSchema.extend({
  createSurface: CreateSurfaceMessageSchema.shape.createSurface.pick({ surfaceId: true }).extend({
    catalogId: z.literal(activityCatalogId),
    components: z.tuple([componentSchema]),
  }).strict(),
});

function plottable({ component, series, xAxis, yAxis, yAxes, labels, orientation }: ActivityComponent) {
  const x = series.columns[xAxis];
  if (!x || (orientation === "horizontal" && component !== "BarChart")) return false;
  if (labels !== "value" && x.kind !== "date") return false;
  if (component === "DataTable") return !xAxis && !yAxis && !yAxes && labels === "value";
  const measures = yAxes ?? [yAxis];
  if (measures[0] !== yAxis || new Set(measures).size !== measures.length ||
      measures.some(i => i === xAxis || series.columns[i]?.kind !== "number")) return false;
  if (component === "PieChart" && (measures.length !== 1 || series.rows.some(row => Number(row[yAxis]) < 0))) return false;
  return series.rows.every((row, i) => row[xAxis] !== null &&
    (series.coverage?.[i] !== "unavailable" || measures.every(j => row[j] === null)));
}

export function createActivitySurface(root: unknown): ActivitySurface | undefined {
  const surface = { version: "1.0", createSurface: {
    surfaceId: crypto.randomUUID(), catalogId: activityCatalogId, components: [root],
  } };
  return activityComponent(surface) ? surface as ActivitySurface : undefined;
}

export function activityComponent(value: unknown): ActivityComponent | undefined {
  const parsed = message.safeParse(value);
  if (!parsed.success) return;
  const { surfaceId } = parsed.data.createSurface;
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(surfaceId)) return;
  const processor = new MessageProcessor([catalog], undefined, { validationConfig: STRICT_VALIDATION });
  try {
    processor.processMessages(parsed.data);
    const root = processor.getSurfaces().get(surfaceId)?.componentsModel.componentsMap.get("root");
    if (!root) return;
    const view = componentSchema.parse({ id: root.id, component: root.type, ...root.properties });
    return plottable(view) ? view : undefined;
  } catch {
    return;
  } finally {
    processor.dispose();
  }
}
