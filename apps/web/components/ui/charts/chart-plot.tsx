"use client";

import {
  Bar,
  ComposedChart,
  Line,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";

type Point = { href?: string; category: string; values: (number | null)[]; labels: string[] };
type PlotProps = {
  kind: "bar" | "line";
  title: string;
  points: Point[];
  series: { key: string; label: string; colour: string }[];
  orientation: "horizontal" | "vertical";
};

export function ChartPlot({ kind, points, series, orientation, title }: PlotProps) {
  const horizontal = orientation === "horizontal";
  const axis = {
    axisLine: false,
    tickLine: false,
    tick: { fill: "var(--ctx-color-text-secondary)", fontSize: 13 },
  };
  return (
    <ResponsiveContainer width="100%" height="100%">
      <ComposedChart
        data={points}
        layout={horizontal ? "vertical" : "horizontal"}
        accessibilityLayer
        title={title}
        margin={{ left: 0, right: 12, top: 8, bottom: 2 }}
      >
        <CartesianGrid
          horizontal={!horizontal}
          vertical={horizontal}
          stroke="var(--ctx-color-border)"
          strokeDasharray="3 4"
        />
        {horizontal ? (
          <XAxis {...axis} type="number" />
        ) : (
          <XAxis {...axis} dataKey="category" tickMargin={8} />
        )}
        {horizontal ? (
          <YAxis {...axis} type="category" dataKey="category" width={100} />
        ) : (
          <YAxis {...axis} width="auto" />
        )}
        <Tooltip
          cursor={
            kind === "line"
              ? { stroke: "var(--ctx-color-border-strong)" }
              : { fill: "var(--ctx-color-surface-subtle)" }
          }
          isAnimationActive={false}
          content={({ active, activeIndex }) => {
            const point = activeIndex == null ? undefined : points[Number(activeIndex)];
            if (!active || !point) return null;
            return (
              <div className="rounded-md border border-border bg-card px-3 py-2 text-caption shadow-surface">
                <p className="mb-1 font-medium">{point.category}</p>
                {series.map((item, i) => (
                  <div key={item.key} className="flex justify-between gap-4">
                    <span>{item.label}</span>
                    <span className="font-medium tabular-nums">{point.labels[i]}</span>
                  </div>
                ))}
              </div>
            );
          }}
        />
        {series.map((item, i) =>
          kind === "line" ? (
            <Line
              key={item.key}
              dataKey={(point: Point) => point.values[i]}
              name={item.label}
              type="linear"
              connectNulls={false}
              stroke={item.colour}
              strokeWidth={2}
              dot={{ r: 3, fill: item.colour }}
              isAnimationActive={false}
            />
          ) : (
            <Bar
              key={item.key}
              dataKey={(point: Point) => point.values[i]}
              name={item.label}
              fill={item.colour}
              radius={horizontal ? [0, 3, 3, 0] : [3, 3, 0, 0]}
              maxBarSize={28}
              cursor={points.some((point) => point.href) ? "pointer" : undefined}
              onClick={(_, index) => {
                const href = points[index]?.href;
                if (href) window.location.assign(href);
              }}
              isAnimationActive={false}
            />
          ),
        )}
      </ComposedChart>
    </ResponsiveContainer>
  );
}
