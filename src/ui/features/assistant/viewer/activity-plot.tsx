import { useLayoutEffect, useRef } from "preact/hooks";
import { init, type EChartsType } from "echarts/core";
import type { ActivityComponent } from "../../../../shared/assistant-visual.ts";
import { chartOptions } from "./activity-options.js";

export function ActivityPlot({ view, onError }: { view: ActivityComponent; onError: () => void }) {
  const host = useRef<HTMLDivElement>(null);
  const fail = useRef(onError);
  fail.current = onError;
  useLayoutEffect(() => {
    const node = host.current!;
    const root = document.documentElement;
    let chart: EChartsType | undefined;
    let failed = false;
    function draw() {
      if (failed || !node.clientWidth || !node.clientHeight) return;
      try {
        const options = chartOptions(view, node.clientWidth, root.dataset["theme"] !== "light");
        if (chart) chart.resize();
        else chart = init(node, null, { renderer: "svg" });
        chart.setOption(options, { notMerge: true });
      } catch {
        failed = true;
        fail.current();
      }
    }
    const size = new ResizeObserver(draw);
    const theme = new MutationObserver(draw);
    size.observe(node);
    theme.observe(root, { attributes: true, attributeFilter: ["data-theme"] });
    return () => {
      size.disconnect();
      theme.disconnect();
      chart?.dispose();
    };
  }, [view]);
  return <div ref={host} class="activity-plot" role="img" aria-label={view.series.title} />;
}
