import { init, use } from "echarts/core";
import { GraphChart } from "echarts/charts";
import { SVGRenderer } from "echarts/renderers";
import type { graphData } from "./memory-graph.tsx";
import { edgeCurve, graphRows, rowSpacing } from "./memory-layout.js";

use([GraphChart, SVGRenderer]);

export function drawGraph(host: HTMLElement, graph: ReturnType<typeof graphData>,
  open: (id: string) => void, inspect: (index: number) => void) {
  const chart = init(host, null, { renderer: "svg", useCoarsePointer: true, pointerSize: 32 });
  const { nodes, edges } = graph;
  let selected: string | undefined;
  function draw() {
    const width = host.clientWidth;
    const height = host.clientHeight;
    if (!width || !height) return;
    const styles = getComputedStyle(host);
    const color = (key: string) => styles.getPropertyValue("--" + key).trim();
    const compact = width < 480;
    const rows = graphRows(graph, Math.max(2, Math.floor(width / 190)));
    const columns = Math.max(...rows.map(row => row.length));
    const labelWidth = Math.min(196, Math.floor(width / columns) - 22);
    // ECharts rounds vertical line coordinates. Use integral pixels and equal scale on both axes.
    const spacing = Math.max(2, 2 * Math.floor(Math.min(310, (width - labelWidth - 20) / Math.max(1, columns - 1)) / 2));
    const step = rowSpacing(height, rows.length);
    const positions = new Map<string, { x: number; y: number }>();
    rows.forEach((row, y) => row.forEach((id, i) => positions.set(id, { x: (i - (row.length - 1) / 2) * spacing, y: y * step })));
    const neighbors = new Set<string>();
    const counts = new Map<string, number>();
    const links = edges.map(edge => {
      const active = selected === edge.source || selected === edge.target;
      if (active) {
        neighbors.add(edge.source);
        neighbors.add(edge.target);
      }
      const pair = JSON.stringify([edge.source, edge.target].sort());
      const parallel = counts.get(pair) ?? 0;
      counts.set(pair, parallel + 1);
      const curveness = edgeCurve(positions.get(edge.source)!, positions.get(edge.target)!, positions.values(), parallel);
      const style = active ? { color: color("action"), width: 2.5 } : { opacity: selected ? 0.32 : 0.8 };
      return { ...edge, lineStyle: { ...style, curveness } };
    });
    const data = nodes.map(({ id, name }) => ({
      id, name: id, ...positions.get(id), label: { formatter: () => name, width: Math.min(labelWidth, name.length * 10 + 12) },
      symbolSize: id === selected ? 26 : neighbors.has(id) ? 21 : 16,
      itemStyle: {
        color: color(id === selected ? "gold" : id.startsWith("note:") ? "ink-muted" : "action"),
        borderColor: color("bg"), borderWidth: 3,
      },
    }));
    const previous = chart.getOption()?.['series'] as { zoom?: number; center?: number[] }[] | undefined;
    chart.resize();
    chart.setOption({ animation: false, series: [{
      type: "graph", layout: "none", roam: true, data, edges: links,
      zoom: previous?.[0]?.zoom ?? 1, center: previous?.[0]?.center,
      left: "center", top: (rows.length - 1) * step > height - 128 ? 42 : "middle", preserveAspect: false,
      width: columns === 1 ? 2 : (columns - 1) * spacing,
      height: rows.length === 1 ? 2 : (rows.length - 1) * step,
      scaleLimit: { min: 0.4, max: 5 }, emphasis: { focus: "adjacency" },
      label: { show: true, position: "bottom", distance: 6, color: color("ink-strong"), fontWeight: 600,
        fontSize: 14, overflow: "break", lineHeight: 17, height: 34, lineOverflow: "truncate",
        backgroundColor: color("bg-elev"), padding: 2 },
      edgeSymbol: ["none", "arrow"], edgeSymbolSize: 8, autoCurveness: true,
      lineStyle: { color: color("ink-muted"), width: 1.5 },
      edgeLabel: { show: !compact && edges.length <= 8 && height / rows.length > 110,
        rotate: 0, formatter: ({value}:{value: string}) => value.length <= 22 ? value : "",
        color: color("ink"), backgroundColor: color("bg-elev"), padding: [3, 5], borderRadius: 5 },
    }] }, { notMerge: true });
  }
  chart.on("click", event => {
    if (event.dataType === "node") open(event.name);
    if (event.dataType === "edge") inspect(event.dataIndex);
  });
  const size = new ResizeObserver(draw);
  const theme = new MutationObserver(draw);
  size.observe(host);
  theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  return {
    select(id?: string) { selected = id; draw(); },
    dispose() { size.disconnect(); theme.disconnect(); chart.dispose(); },
  };
}
