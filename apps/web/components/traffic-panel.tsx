'use client';

import { useMemo, useState } from 'react';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {
  type Overview,
  type TrafficPoint,
  type TrafficSeries,
  type TrafficSummary,
  usePoll,
} from '@/lib/api';
import { type DateRange, formatRange, historyQuery, spansDays } from '@/lib/range';
import { formatBytes, formatNumber } from '@/lib/utils';
import { Button } from './ui/button';
import { CardBody, CollapsibleCard, Empty } from './ui/card';

const WINDOWS = [
  { label: '1h', minutes: 60 },
  { label: '6h', minutes: 360 },
  { label: '24h', minutes: 1440 },
] as const;

const ALL = '__all__';

const AXIS = { stroke: 'var(--axis)', fontSize: 11, tickLine: false } as const;

/**
 * Entry animations are off on every series.
 *
 * The panel re-polls every 15s, and Recharts replays its draw-in on each new dataset — a
 * monitoring dashboard that redraws itself four times a minute is distracting rather than
 * lively, and the motion carries no information about the data.
 */
const NO_ANIMATION = { isAnimationActive: false } as const;

/**
 * `14:30`, or `9/3 14:00` once the window covers more than one day — a clock alone cannot say
 * which day a point belongs to.
 */
function formatClock(t: number, stepMinutes: number, multiDay = false): string {
  const date = new Date(t);
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const clock = stepMinutes >= 60 ? `${hh}:00` : `${hh}:${mm}`;
  if (!multiDay) return clock;
  const day = `${date.getMonth() + 1}/${date.getDate()}`;
  return stepMinutes >= 1440 ? day : `${day} ${clock}`;
}

/** Sums every target's points onto one timeline, for the "All targets" view. */
function mergePoints(series: { target: string; points: TrafficPoint[] }[]): TrafficPoint[] {
  const merged = new Map<number, TrafficPoint>();
  for (const entry of series) {
    for (const point of entry.points) {
      const existing = merged.get(point.t);
      if (!existing) {
        merged.set(point.t, { ...point });
        continue;
      }
      existing.requests += point.requests;
      existing.s2xx += point.s2xx;
      existing.s3xx += point.s3xx;
      existing.s4xx += point.s4xx;
      existing.s5xx += point.s5xx;
      existing.p95Ms = Math.max(existing.p95Ms, point.p95Ms);
    }
  }
  return [...merged.values()].sort((a, b) => a.t - b.t);
}

interface TooltipRow {
  label: string;
  value: string;
  color?: string;
}

function ChartTooltip({
  active,
  payload,
  stepMinutes,
  multiDay,
  rows,
}: {
  active?: boolean;
  payload?: { payload: TrafficPoint }[];
  stepMinutes: number;
  multiDay?: boolean;
  rows: (point: TrafficPoint) => TooltipRow[];
}) {
  if (!active || !payload?.length) return null;
  const point = payload[0].payload;

  return (
    <div className="rounded-lg border border-hairline bg-raised px-3 py-2 text-xs shadow-lg">
      <p className="tabular mb-1 font-medium text-ink">
        {formatClock(point.t, stepMinutes, multiDay)}
      </p>
      <ul className="space-y-0.5">
        {rows(point).map((row) => (
          <li key={row.label} className="flex items-center gap-2">
            {row.color ? (
              <span
                aria-hidden
                className="size-2 shrink-0 rounded-[2px]"
                style={{ background: row.color }}
              />
            ) : null}
            <span className="text-ink-muted">{row.label}</span>
            <span className="tabular ml-auto font-medium text-ink">{row.value}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Legend({ items }: { items: { label: string; color: string }[] }) {
  return (
    <ul className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-ink-2">
      {items.map((item) => (
        <li key={item.label} className="flex items-center gap-1.5">
          <span aria-hidden className="size-2.5 rounded-[2px]" style={{ background: item.color }} />
          {item.label}
        </li>
      ))}
    </ul>
  );
}

/** Adds `host=` to a query that may or may not already have one. */
function withHost(query: string, host: string | null): string {
  if (!host) return query;
  const param = `host=${encodeURIComponent(host)}`;
  return query ? `${query}&${param}` : `?${param}`;
}

/** `host` comes from the switcher at the top of the page; null adds every host's log up. */
export function TrafficPanel({
  overview,
  range,
  host,
}: {
  overview: Overview | null;
  range: DateRange | null;
  host: string | null;
}) {
  const [minutes, setMinutes] = useState<number>(60);
  const [target, setTarget] = useState<string>(ALL);

  const { data } = usePoll<TrafficSeries>(
    `/api/traffic${withHost(historyQuery(range, `minutes=${minutes}`), host)}`,
    range ? 0 : 15_000,
  );
  const { data: summary } = usePoll<TrafficSummary>(
    `/api/traffic/summary${withHost(historyQuery(range, ''), host)}`,
    range ? 0 : 15_000,
  );
  const multiDay = spansDays(range);

  const targets = useMemo(
    () => (data?.series ?? []).map((s) => s.target).sort((a, b) => a.localeCompare(b)),
    [data],
  );

  const points = useMemo(() => {
    if (!data) return [];
    if (target === ALL) return mergePoints(data.series);
    return data.series.find((s) => s.target === target)?.points ?? [];
  }, [data, target]);

  const step = data?.stepMinutes ?? 1;
  const hasErrors = points.some((p) => p.s4xx > 0 || p.s5xx > 0);

  if (!overview?.traffic.enabled) {
    return (
      <CollapsibleCard title="Request traffic">
        <Empty>
          Traffic monitoring is off. Set <code>traffic.enabled: true</code> in watchcat.yml and
          point <code>traffic.accessLogPath</code> at your nginx access log — see docs/nginx.md.
        </Empty>
      </CollapsibleCard>
    );
  }

  return (
    <CollapsibleCard
      title="Request traffic"
      subtitle={
        host
          ? `Requests ${host}'s nginx served`
          : overview.traffic.tailing
            ? `Tailing ${overview.traffic.accessLogPath} · ${formatNumber(
                overview.traffic.linesParsed,
              )} of ${formatNumber(overview.traffic.linesRead)} lines parsed`
            : 'Not tailing the access log yet'
      }
      action={
        <div className="flex flex-wrap items-center gap-1.5">
          <select
            aria-label="Traffic target"
            value={target}
            onChange={(event) => setTarget(event.target.value)}
            className="h-7 rounded-md border border-hairline bg-transparent px-2 text-xs text-ink-2"
          >
            <option value={ALL}>All targets</option>
            {targets.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
          {range
            ? null
            : WINDOWS.map((window) => (
                <Button
                  key={window.label}
                  active={minutes === window.minutes}
                  onClick={() => setMinutes(window.minutes)}
                >
                  {window.label}
                </Button>
              ))}
        </div>
      }
    >
      {points.length === 0 ? (
        <Empty>
          {range ? (
            <>No requests were recorded on {formatRange(range)}.</>
          ) : (
            <>
              No requests recorded yet in this window. If nginx is serving traffic, check that the
              log format matches <code>traffic.format</code> and that your targets match a host or
              upstream.
            </>
          )}
        </Empty>
      ) : (
        <CardBody className="space-y-6">
          <figure>
            <figcaption className="mb-2 text-xs font-medium text-ink-2">
              Requests per {step === 1 ? 'minute' : `${step} minutes`}
            </figcaption>
            <ResponsiveContainer width="100%" height={180}>
              <AreaChart data={points} margin={{ top: 4, right: 8, bottom: 0, left: -12 }}>
                <CartesianGrid vertical={false} stroke="var(--grid)" />
                <XAxis
                  dataKey="t"
                  {...AXIS}
                  axisLine={{ stroke: 'var(--axis)' }}
                  tickFormatter={(t: number) => formatClock(t, step, multiDay)}
                  minTickGap={multiDay ? 64 : 40}
                />
                <YAxis {...AXIS} axisLine={false} width={44} allowDecimals={false} />
                <Tooltip
                  cursor={{ stroke: 'var(--axis)', strokeWidth: 1 }}
                  content={
                    <ChartTooltip
                      stepMinutes={step}
                      multiDay={multiDay}
                      rows={(point) => [
                        { label: 'Requests', value: formatNumber(point.requests) },
                        { label: '4xx', value: formatNumber(point.s4xx) },
                        { label: '5xx', value: formatNumber(point.s5xx) },
                      ]}
                    />
                  }
                />
                <Area
                  {...NO_ANIMATION}
                  type="monotone"
                  dataKey="requests"
                  stroke="var(--series-1)"
                  strokeWidth={2}
                  fill="var(--series-1)"
                  fillOpacity={0.16}
                  activeDot={{ r: 4, stroke: 'var(--surface)', strokeWidth: 2 }}
                />
              </AreaChart>
            </ResponsiveContainer>
          </figure>

          <div className="grid grid-cols-[minmax(0,1fr)] gap-6 lg:grid-cols-2">
            <figure>
              <figcaption className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-medium text-ink-2">Errors</span>
                <Legend
                  items={[
                    { label: '4xx client', color: 'var(--serious)' },
                    { label: '5xx server', color: 'var(--critical)' },
                  ]}
                />
              </figcaption>
              {hasErrors ? (
                <ResponsiveContainer width="100%" height={140}>
                  <BarChart data={points} margin={{ top: 4, right: 8, bottom: 0, left: -12 }}>
                    <CartesianGrid vertical={false} stroke="var(--grid)" />
                    <XAxis
                      dataKey="t"
                      {...AXIS}
                      axisLine={{ stroke: 'var(--axis)' }}
                      tickFormatter={(t: number) => formatClock(t, step, multiDay)}
                      minTickGap={multiDay ? 64 : 40}
                    />
                    <YAxis {...AXIS} axisLine={false} width={44} allowDecimals={false} />
                    <Tooltip
                      cursor={{ fill: 'var(--ink)', fillOpacity: 0.04 }}
                      content={
                        <ChartTooltip
                          stepMinutes={step}
                          multiDay={multiDay}
                          rows={(point) => [
                            {
                              label: '4xx client',
                              value: formatNumber(point.s4xx),
                              color: 'var(--serious)',
                            },
                            {
                              label: '5xx server',
                              value: formatNumber(point.s5xx),
                              color: 'var(--critical)',
                            },
                          ]}
                        />
                      }
                    />
                    {/* The surface-coloured stroke is the 2px gap between stacked segments. */}
                    <Bar
                      {...NO_ANIMATION}
                      dataKey="s4xx"
                      stackId="errors"
                      fill="var(--serious)"
                      stroke="var(--surface)"
                      strokeWidth={2}
                    />
                    <Bar
                      {...NO_ANIMATION}
                      dataKey="s5xx"
                      stackId="errors"
                      fill="var(--critical)"
                      stroke="var(--surface)"
                      strokeWidth={2}
                      radius={[3, 3, 0, 0]}
                    />
                  </BarChart>
                </ResponsiveContainer>
              ) : (
                <p className="flex h-[140px] items-center justify-center text-sm text-ink-muted">
                  No 4xx or 5xx responses in this window.
                </p>
              )}
            </figure>

            <figure>
              <figcaption className="mb-2 text-xs font-medium text-ink-2">
                p95 response time (ms)
              </figcaption>
              <ResponsiveContainer width="100%" height={140}>
                <LineChart data={points} margin={{ top: 4, right: 8, bottom: 0, left: -12 }}>
                  <CartesianGrid vertical={false} stroke="var(--grid)" />
                  <XAxis
                    dataKey="t"
                    {...AXIS}
                    axisLine={{ stroke: 'var(--axis)' }}
                    tickFormatter={(t: number) => formatClock(t, step, multiDay)}
                    minTickGap={multiDay ? 64 : 40}
                  />
                  <YAxis {...AXIS} axisLine={false} width={52} />
                  <Tooltip
                    cursor={{ stroke: 'var(--axis)', strokeWidth: 1 }}
                    content={
                      <ChartTooltip
                        stepMinutes={step}
                        multiDay={multiDay}
                        rows={(point) => [
                          { label: 'p95', value: `${formatNumber(point.p95Ms)} ms` },
                        ]}
                      />
                    }
                  />
                  <Line
                    {...NO_ANIMATION}
                    type="monotone"
                    dataKey="p95Ms"
                    stroke="var(--series-1)"
                    strokeWidth={2}
                    dot={false}
                    activeDot={{ r: 4, stroke: 'var(--surface)', strokeWidth: 2 }}
                  />
                </LineChart>
              </ResponsiveContainer>
            </figure>
          </div>

          <TrafficTable summary={summary} range={range} />
        </CardBody>
      )}
    </CollapsibleCard>
  );
}

/** The table view. It is also the relief for status hues that sit under 3:1 on light. */
function TrafficTable({
  summary,
  range,
}: {
  summary: TrafficSummary | null;
  range: DateRange | null;
}) {
  const items = summary?.items ?? [];
  if (items.length === 0) return null;

  // A range replaces the three rolling windows with one total for the days being read: "last
  // 24h" is not a column you can put next to September.
  const totalsOf = (item: (typeof items)[number]) => (range ? item.range : item.h24);
  const suffix = range ? '' : ' (24h)';

  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[38rem] text-sm">
        <caption className="mb-2 text-left text-xs font-medium text-ink-2">
          Totals by target{range ? ` · ${formatRange(range)}` : ''}
        </caption>
        <thead>
          <tr className="border-b border-hairline text-left text-xs text-ink-muted">
            <th className="py-2 pr-4 font-medium">Target</th>
            {range ? (
              <th className="py-2 pr-4 text-right font-medium">Requests</th>
            ) : (
              <>
                <th className="py-2 pr-4 text-right font-medium">Last 5m</th>
                <th className="py-2 pr-4 text-right font-medium">Last 1h</th>
                <th className="py-2 pr-4 text-right font-medium">Last 24h</th>
              </>
            )}
            <th className="py-2 pr-4 text-right font-medium">4xx / 5xx{suffix}</th>
            <th className="py-2 pr-4 text-right font-medium">Peak p95</th>
            <th className="py-2 text-right font-medium">Bytes{suffix}</th>
          </tr>
        </thead>
        <tbody className="tabular">
          {items.map((item) => {
            const totals = totalsOf(item);
            return (
              <tr key={item.target} className="border-b border-hairline/60 last:border-0">
                <td className="py-2 pr-4 font-medium text-ink">{item.target}</td>
                {range ? (
                  <td className="py-2 pr-4 text-right text-ink-2">
                    {formatNumber(totals?.requests ?? 0)}
                  </td>
                ) : (
                  <>
                    <td className="py-2 pr-4 text-right text-ink-2">
                      {formatNumber(item.m5?.requests ?? 0)}
                    </td>
                    <td className="py-2 pr-4 text-right text-ink-2">
                      {formatNumber(item.h1?.requests ?? 0)}
                    </td>
                    <td className="py-2 pr-4 text-right text-ink-2">
                      {formatNumber(item.h24?.requests ?? 0)}
                    </td>
                  </>
                )}
                <td className="py-2 pr-4 text-right">
                  <span className="text-ink-2">{formatNumber(totals?.s4xx ?? 0)}</span>
                  <span className="text-ink-muted"> / </span>
                  <span className={totals?.s5xx ? 'font-medium text-critical' : 'text-ink-2'}>
                    {formatNumber(totals?.s5xx ?? 0)}
                  </span>
                </td>
                <td className="py-2 pr-4 text-right text-ink-2">
                  {totals?.peakP95Ms ? `${formatNumber(totals.peakP95Ms)} ms` : '—'}
                </td>
                <td className="py-2 text-right text-ink-2">{formatBytes(totals?.bytes ?? 0)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
