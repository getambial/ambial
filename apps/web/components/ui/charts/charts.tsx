"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import { t } from "@/i18n";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../table";

export type ChartSeries<Row> = {
  key: string;
  label: string;
  tone: "accent" | "secondary";
  value: (row: Row) => number | null;
  display: (row: Row) => string;
};

type ChartProps<Row> = {
  title: string;
  categoryHeading: string;
  rows: readonly Row[];
  category: (row: Row) => string;
  categoryHref?: (row: Row) => string;
  series: readonly ChartSeries<Row>[];
};
export type BarChartProps<Row> = ChartProps<Row> & { orientation?: "horizontal" | "vertical" };
export type LineChartProps<Row> = ChartProps<Row>;

const seriesColours = {
  accent: "var(--ctx-color-data)",
  secondary: "var(--ctx-color-text-secondary)",
};

const Plot = dynamic(() => import("./chart-plot").then((module) => module.ChartPlot), {
  ssr: false,
});

export function BarChart<Row>(props: BarChartProps<Row>) {
  return <ChartFigure {...props} kind="bar" />;
}

export function LineChart<Row>(props: LineChartProps<Row>) {
  return <ChartFigure {...props} kind="line" />;
}

function ChartFigure<Row>({
  kind,
  title,
  categoryHeading,
  rows,
  category,
  categoryHref,
  series,
  orientation = "vertical",
}: BarChartProps<Row> & { kind: "line" | "bar" }) {
  if (!rows.length || !series.length) {
    return <p className="text-caption text-muted-foreground">{t("controls.chartEmpty")}</p>;
  }
  const points = rows.map((row) => ({
    category: category(row),
    href: categoryHref?.(row),
    values: series.map((item) => item.value(row)),
    labels: series.map((item) => item.display(row)),
  }));
  return (
    <figure aria-label={title} className="min-w-0">
      {series.length > 1 && (
        <ul className="mb-3 flex flex-wrap gap-x-4 gap-y-1 text-caption">
          {series.map((item) => (
            <li key={item.key} className="flex items-center gap-2">
              <span
                aria-hidden
                className="size-2 rounded-sm"
                style={{ background: seriesColours[item.tone] }}
              />
              {item.label}
            </li>
          ))}
        </ul>
      )}
      <div
        style={{
          height: orientation === "horizontal" ? Math.max(160, points.length * 44 + 24) : 224,
        }}
      >
        <Plot
          kind={kind}
          points={points}
          series={series.map(({ key, label, tone }) => ({
            key,
            label,
            colour: seriesColours[tone],
          }))}
          orientation={orientation}
          title={title}
        />
      </div>
      <details className="mt-3">
        <summary className="cursor-pointer text-caption font-medium">
          {t("controls.chartData")}
        </summary>
        <Table aria-label={title}>
          <TableHeader>
            <TableRow>
              <TableHead>{categoryHeading}</TableHead>
              {series.map((item) => (
                <TableHead key={item.key} align="end">
                  {item.label}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {points.map((point) => (
              <TableRow key={point.category}>
                <TableCell>
                  {point.href ? (
                    <Link
                      href={point.href}
                      className="font-medium text-foreground underline underline-offset-4"
                    >
                      {point.category}
                    </Link>
                  ) : (
                    point.category
                  )}
                </TableCell>
                {series.map((item, j) => (
                  <TableCell key={item.key} align="end">
                    {point.labels[j]}
                  </TableCell>
                ))}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </details>
    </figure>
  );
}
