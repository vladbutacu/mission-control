import type { ActivitySurface } from "../../../shared/assistant-visual.ts";
import { activityCatalogId } from "../../../shared/visual-dataset.ts";

export const meetings: ActivitySurface = {
  version: "1.0",
  createSurface: {
    surfaceId: "c2d01b72-2cde-4e06-b5c9-134e0c48d54c",
    catalogId: activityCatalogId,
    components: [{
      id: "root", component: "BarChart", xAxis: 0, yAxis: 1, labels: "value", orientation: "vertical",
      series: {
        title: "Meeting hours this week",
        columns: [{ label: "Day", kind: "text" }, { label: "Hours", kind: "number" }],
        rows: [["Mon", 3], ["Tue", 2], ["Wed", 4], ["Thu", 1], ["Fri", 2]],
      },
    }],
  },
};
