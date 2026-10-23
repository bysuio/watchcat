import { Controller, Get, Query } from '@nestjs/common';
import { parseTimeRange, spanMinutes, stepMinutesFor } from '../common/time-range.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { TrafficService } from './traffic.service.js';

const MINUTE_MS = 60_000;
/** Points returned by the series endpoint, regardless of the window asked for. */
const MAX_POINTS = 180;

interface Point {
  t: number;
  requests: number;
  s2xx: number;
  s3xx: number;
  s4xx: number;
  s5xx: number;
  p95Ms: number;
}

/**
 * Adds a minute from another host into the point for the same minute. Requests add up; p95 takes
 * the worse of the two, as downsampling does, since the hosts' samples are not kept.
 */
function mergeInto(existing: Point, point: Point): void {
  existing.requests += point.requests;
  existing.s2xx += point.s2xx;
  existing.s3xx += point.s3xx;
  existing.s4xx += point.s4xx;
  existing.s5xx += point.s5xx;
  existing.p95Ms = Math.max(existing.p95Ms, point.p95Ms);
}

/** Collapses one-minute rows into at most MAX_POINTS points so a 24h window stays plottable. */
function downsample(points: Point[], stepMinutes: number): Point[] {
  if (stepMinutes <= 1) return points;

  const stepMs = stepMinutes * MINUTE_MS;
  const grouped = new Map<number, Point>();

  for (const point of points) {
    const key = Math.floor(point.t / stepMs) * stepMs;
    const existing = grouped.get(key);
    if (!existing) {
      grouped.set(key, { ...point, t: key });
      continue;
    }
    // Worst minute in the group: averaging percentiles hides the spike that matters.
    mergeInto(existing, point);
  }

  return [...grouped.values()].sort((a, b) => a.t - b.t);
}

/** `?host=TK` narrows to one machine's log; without it every host's rows add up. */
function hostWhere(host?: string): { host?: string } {
  return host ? { host } : {};
}

@Controller('api/traffic')
export class TrafficController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly traffic: TrafficService,
  ) {}

  /**
   * `?minutes=` is the rolling window the live dashboard uses; `?from=&to=` pins an explicit
   * one and wins when both are given.
   */
  @Get()
  async series(
    @Query('minutes') minutes?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('host') host?: string,
  ) {
    const range = parseTimeRange(from, to);
    const window = range ? spanMinutes(range) : Math.min(Math.max(Number(minutes) || 60, 5), 1440);
    const start = range ? range.from : new Date(Date.now() - window * MINUTE_MS);
    const end = range ? range.to : new Date();

    const rows = await this.prisma.trafficBucket.findMany({
      where: { bucketStart: { gte: start, lte: end }, ...hostWhere(host) },
      orderBy: { bucketStart: 'asc' },
    });

    const byTarget = new Map<string, Point[]>();
    for (const row of rows) {
      const list = byTarget.get(row.target) ?? [];
      const point = {
        t: row.bucketStart.getTime(),
        requests: row.requests,
        s2xx: row.s2xx,
        s3xx: row.s3xx,
        s4xx: row.s4xx,
        s5xx: row.s5xx,
        p95Ms: Math.round(row.p95Ms),
      };
      // Rows come ordered by minute, so another host's row for the same minute is the last one.
      const last = list.at(-1);
      if (last && last.t === point.t) mergeInto(last, point);
      else list.push(point);
      byTarget.set(row.target, list);
    }

    const step = stepMinutesFor(window, MAX_POINTS);
    return {
      window,
      stepMinutes: step,
      from: start.toISOString(),
      to: end.toISOString(),
      series: [...byTarget.entries()]
        .map(([target, points]) => ({ target, points: downsample(points, step) }))
        .sort((a, b) => a.target.localeCompare(b.target)),
    };
  }

  /**
   * Totals per target. Without a range that is the three rolling windows the table shows; with
   * one it is a single `range` total, because "last 24h" means nothing while looking at March.
   */
  @Get('summary')
  async summary(
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('host') host?: string,
  ) {
    const range = parseTimeRange(from, to);
    const windows: Record<string, { gte: Date; lte?: Date }> = range
      ? { range: { gte: range.from, lte: range.to } }
      : {
          m5: { gte: new Date(Date.now() - 5 * MINUTE_MS) },
          h1: { gte: new Date(Date.now() - 60 * MINUTE_MS) },
          h24: { gte: new Date(Date.now() - 1440 * MINUTE_MS) },
        };

    const entries = await Promise.all(
      Object.entries(windows).map(async ([key, bucketStart]) => {
        const rows = await this.prisma.trafficBucket.groupBy({
          by: ['target'],
          where: { bucketStart, ...hostWhere(host) },
          _sum: { requests: true, s4xx: true, s5xx: true, bytes: true },
          _max: { p95Ms: true },
        });
        return [key, rows] as const;
      }),
    );

    const targets = new Map<string, Record<string, unknown>>();
    for (const [key, rows] of entries) {
      for (const row of rows) {
        const entry = targets.get(row.target) ?? { target: row.target };
        entry[key] = {
          requests: row._sum.requests ?? 0,
          s4xx: row._sum.s4xx ?? 0,
          s5xx: row._sum.s5xx ?? 0,
          bytes: row._sum.bytes ?? 0,
          // Peak of the per-minute p95s: averaging percentiles would hide the worst minute.
          peakP95Ms: Math.round(row._max.p95Ms ?? 0),
        };
        targets.set(row.target, entry);
      }
    }

    return {
      items: [...targets.values()].sort((a, b) => String(a.target).localeCompare(String(b.target))),
    };
  }

  @Get('status')
  status() {
    return this.traffic.status;
  }
}
