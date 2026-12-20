import { use, type EChartsCoreOption } from "echarts/core";
import { BarChart, LineChart, PieChart, ScatterChart } from "echarts/charts";
import { GridComponent, LegendComponent, TooltipComponent } from "echarts/components";
import { SVGRenderer } from "echarts/renderers";
import type { ActivityComponent, VisualDataset } from "../../../../shared/assistant-visual.ts";

use([BarChart, LineChart, PieChart, ScatterChart, GridComponent, LegendComponent, TooltipComponent, SVGRenderer]);

type Column = VisualDataset["columns"][number];

function heading({ label, unit }: Column) {
  return unit && unit !== label ? label + " (" + unit + ")" : label;
}

const day = 86_400_000;

function dateFormatter({ labels, xAxis, series }: ActivityComponent) {
  if (labels === "value") return (timestamp: number) => new Date(timestamp).toISOString().slice(0, 10);
  const years = new Set(series.rows.map(row => String(row[xAxis]).slice(0, 4)));
  const format = new Intl.DateTimeFormat("en", { timeZone: "UTC", ...(labels === "weekday" && years.size === 1
    ? { weekday: "short" } : { month: "short", day: "numeric", ...(years.size > 1 && { year: "numeric" }) }) });
  return (timestamp: number) => format.format(timestamp);
}

export function chartOptions(view: ActivityComponent, width: number, dark: boolean): EChartsCoreOption {
  const { component, xAxis, yAxis, series: { columns, rows } } = view;
  const measures = view.yAxes ?? [yAxis];
  const horizontal = view.orientation === "horizontal";
  const bar = component === "BarChart";
  const scatter = component === "ScatterChart";
  const pie = component === "PieChart";
  const numeric = columns[xAxis]!.kind === "number";
  // ECharts pads the range on both ends before computing tick intervals.
  const dimensions = numeric ? [xAxis, ...measures] : measures;
  if (rows.some(row => dimensions.some(i => typeof row[i] === "number" && !Number.isFinite(row[i] * 2)))) {
    throw new RangeError("Chart range exceeds numeric precision.");
  }
  const dated = columns[xAxis]!.kind === "date";
  const format = dated ? dateFormatter(view) : undefined;
  const labels = rows.map(row => format ? format(Date.parse(String(row[xAxis]))) : String(row[xAxis]));
  const ink = dark ? "#e1e6ed" : "#1d2732";
  const muted = dark ? "#adb5c2" : "#535e70";
  const gridLine = dark ? "#313641" : "#e2e7ec";
  const legend = view.legend !== false;
  const narrow = width < 420;
  const base = {
    animation: false, useUTC: true,
    color: view.colors ?? (dark
      ? ["#2dd4bf", "#ffba76", "#9aaeff", "#fa8eaf", "#cda4ff", "#9fd477"]
      : ["#087d71", "#ad5400", "#4358c9", "#bd3261", "#8240b7", "#40802a"]),
    textStyle: { color: ink, fontFamily: "system-ui, sans-serif" },
    legend: {
      show: legend, type: "scroll", top: 0, left: 0, right: 0, itemWidth: 18, itemHeight: 9,
      textStyle: { color: ink, overflow: "truncate", width: Math.max(70, width - 122) },
      pageTextStyle: { color: muted }, pageIconColor: ink, pageIconInactiveColor: gridLine,
    },
    tooltip: { renderMode: "richText", confine: true, trigger: pie || scatter ? "item" : "axis",
      backgroundColor: dark ? "#202630" : "#fff", borderColor: gridLine, textStyle: { color: ink } },
  };
  if (pie) return {
    ...base,
    series: [{
      type: "pie", name: heading(columns[yAxis]!), radius: narrow ? "72%" : "62%", center: ["50%", legend ? "55%" : "50%"],
      stillShowZeroSum: false, label: { show: !narrow, color: ink, alignTo: "edge", edgeDistance: 6 },
      data: rows.map((row, i) => ({ name: labels[i], value: row[yAxis] })),
    }],
  };
  const names = measures.map(index => heading(columns[index]!));
  const units = new Set(measures.map(index => columns[index]!.unit));
  const axis = {
    nameLocation: "middle", nameGap: 10, nameMoveOverlap: true,
    nameTextStyle: { color: ink, fontWeight: 500, overflow: "truncate", width: narrow ? 145 : 218 },
    axisLine: { onZero: false, lineStyle: { color: muted } }, axisTick: { show: false },
    axisLabel: { color: muted, hideOverlap: true, overflow: "truncate", width: narrow ? 55 : 105 },
    splitNumber: narrow ? 4 : 6,
  };
  // A single day has no time span. Center it on one named tick.
  const temporal = dated && rows.some(row => row[xAxis] !== rows[0]![xAxis]);
  const points = rows.map((row, index) => ({
    row, x: temporal ? Date.parse(String(row[xAxis])) : numeric ? Number(row[xAxis]) : index,
  }));
  if (temporal || (numeric && !bar && !scatter)) points.sort((a, b) => a.x - b.x);
  const domain = {
    ...axis, name: heading(columns[xAxis]!),
    ...(temporal ? { type: "time", minInterval: day, axisLabel: { ...axis.axisLabel, formatter: format } }
      : numeric ? { type: "value", scale: true, boundaryGap: bar ? ["7%", "7%"] : [0, 0] }
      : { type: "category", data: labels, boundaryGap: bar }),
    splitLine: { show: false },
  };
  const measure = {
    ...axis, type: "value", name: measures.length === 1 ? names[0] : units.size === 1 ? columns[measures[0]!]!.unit ?? "" : "",
    splitLine: { lineStyle: { color: gridLine } },
  };
  return {
    ...base,
    grid: { top: legend ? 46 : 14, left: 4, right: 10, bottom: 6, outerBoundsMode: "same" },
    xAxis: horizontal ? measure : domain,
    yAxis: horizontal ? { ...domain, inverse: !numeric } : measure,
    series: measures.map((column, i) => ({
      type: bar ? "bar" : scatter ? "scatter" : "line", name: names[i],
      ...(component === "AreaChart" && { areaStyle: { opacity: 0.18 } }),
      ...(bar ? { barMaxWidth: 48 } : { symbolSize: scatter ? 9 : 6, symbol: "circle", connectNulls: false }),
      data: points.map(({ row, x }) => {
        return horizontal ? [row[column], x] : [x, row[column]];
      }),
    })),
  };
}
