import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from 'recharts'
import {
  type ChartConfig,
  ChartContainer,
  ChartLegend,
  ChartLegendContent,
  ChartTooltip,
  ChartTooltipContent,
} from '@/components/ui/chart'
import type { SeriesPoint } from '@/server/analytics/queries'
import { bucketLabel } from './format'

// Two small trend charts. Marks follow the dataviz specs: one axis, thin columns (≤ 24px) with 4px
// rounded data-ends, a 2px line, hairline grid, a legend for every multi-series chart, and a
// tooltip per bucket. "Found" is the grey context; "resolved" is the emphasised series, side by side
// in each bucket (resolutions arrive in bursts when PRs close, so a line would read as noise).

const findingsConfig = {
  found: { label: 'Found', color: 'var(--chart-5)' },
  resolved: { label: 'Resolved', color: 'var(--chart-1)' },
} satisfies ChartConfig

const reviewsConfig = {
  completed: { label: 'Completed', color: 'var(--chart-1)' },
  failed: { label: 'Failed', color: 'var(--destructive)' },
  skipped: { label: 'Skipped or superseded', color: 'var(--chart-5)' },
} satisfies ChartConfig

function useRows(series: SeriesPoint[]) {
  return series.map((p) => ({ ...p, label: bucketLabel(p.start, p.end), long: bucketLabel(p.start, p.end, true) }))
}

const axis = {
  tickLine: false,
  axisLine: false,
  tickMargin: 8,
  fontSize: 11,
} as const

/** Tick every few buckets so labels never collide (30 days → about weekly). */
const interval = (n: number) => (n > 14 ? Math.ceil(n / 6) - 1 : n > 8 ? 1 : 0)

function tooltipLabel(_: unknown, payload: ReadonlyArray<{ payload?: { long?: string } }>) {
  return payload[0]?.payload?.long ?? ''
}

export function FindingsTrendChart({ series }: { series: SeriesPoint[] }) {
  const rows = useRows(series)
  return (
    <ChartContainer config={findingsConfig} className="aspect-auto h-56 w-full">
      <BarChart data={rows} margin={{ top: 8, right: 4, left: -16, bottom: 0 }} barCategoryGap="20%" barGap={2}>
        <CartesianGrid vertical={false} strokeWidth={1} />
        <XAxis dataKey="label" {...axis} interval={interval(rows.length)} minTickGap={8} />
        <YAxis {...axis} allowDecimals={false} width={44} />
        <ChartTooltip cursor={{ fillOpacity: 0.5 }} content={<ChartTooltipContent labelFormatter={tooltipLabel} />} />
        <ChartLegend verticalAlign="top" align="right" content={<ChartLegendContent className="justify-end" />} />
        <Bar
          isAnimationActive={false}
          dataKey="found"
          fill="var(--color-found)"
          radius={[4, 4, 0, 0]}
          maxBarSize={12}
        />
        <Bar
          isAnimationActive={false}
          dataKey="resolved"
          fill="var(--color-resolved)"
          radius={[4, 4, 0, 0]}
          maxBarSize={12}
        />
      </BarChart>
    </ChartContainer>
  )
}

export function ReviewsTrendChart({ series }: { series: SeriesPoint[] }) {
  const rows = useRows(series)
  const hasFailed = rows.some((r) => r.failed > 0)
  const hasSkipped = rows.some((r) => r.skipped > 0)
  return (
    <ChartContainer config={reviewsConfig} className="aspect-auto h-56 w-full">
      <BarChart data={rows} margin={{ top: 8, right: 4, left: -16, bottom: 0 }} barCategoryGap="25%">
        <CartesianGrid vertical={false} strokeWidth={1} />
        <XAxis dataKey="label" {...axis} interval={interval(rows.length)} minTickGap={8} />
        <YAxis {...axis} allowDecimals={false} width={44} />
        <ChartTooltip cursor={{ fillOpacity: 0.5 }} content={<ChartTooltipContent labelFormatter={tooltipLabel} />} />
        <ChartLegend verticalAlign="top" align="right" content={<ChartLegendContent className="justify-end" />} />
        {/* 2px surface gap between stacked segments; only the top segment gets the rounded end. */}
        <Bar
          isAnimationActive={false}
          dataKey="completed"
          stackId="r"
          fill="var(--color-completed)"
          stroke="var(--card)"
          strokeWidth={hasFailed || hasSkipped ? 1 : 0}
          maxBarSize={24}
          radius={hasFailed || hasSkipped ? 0 : [4, 4, 0, 0]}
        />
        {hasFailed ? (
          <Bar
            isAnimationActive={false}
            dataKey="failed"
            stackId="r"
            fill="var(--color-failed)"
            stroke="var(--card)"
            strokeWidth={1}
            maxBarSize={24}
            radius={hasSkipped ? 0 : [4, 4, 0, 0]}
          />
        ) : null}
        {hasSkipped ? (
          <Bar
            isAnimationActive={false}
            dataKey="skipped"
            stackId="r"
            fill="var(--color-skipped)"
            stroke="var(--card)"
            strokeWidth={1}
            maxBarSize={24}
            radius={[4, 4, 0, 0]}
          />
        ) : null}
      </BarChart>
    </ChartContainer>
  )
}
