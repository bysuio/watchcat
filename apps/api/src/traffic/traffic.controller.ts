import { Controller, Get, Query } from '@nestjs/common';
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
    existing.requests += point.requests;
    existing.s2xx += point.s2xx;
    existing.s3xx += point.s3xx;
    existing.s4xx += point.s4xx;
    existing.s5xx += point.s5xx;
    // Worst minute in the group: averaging percentiles hides the spike that matters.
    existing.p95Ms = Math.max(existing.p95Ms, point.p95Ms);
  }

  return [...grouped.values()].sort((a, b) => a.t - b.t);
}

@Controller('api/traffic')
export class TrafficController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly traffic: TrafficService,
  ) {}

  @Get()
  async series(@Query('minutes') minutes?: string) {
    const window = Math.min(Math.max(Number(minutes) || 60, 5), 1440);
    const since = new Date(Date.now() - window * MINUTE_MS);

    const rows = await this.prisma.trafficBucket.findMany({
      where: { bucketStart: { gte: since } },
      orderBy: { bucketStart: 'asc' },
    });

    const byTarget = new Map<string, Point[]>();
    for (const row of rows) {
      const list = byTarget.get(row.target) ?? [];
      list.push({
        t: row.bucketStart.getTime(),
        requests: row.requests,
        s2xx: row.s2xx,
        s3xx: row.s3xx,
        s4xx: row.s4xx,
        s5xx: row.s5xx,
        p95Ms: Math.round(row.p95Ms),
      });
      byTarget.set(row.target, list);
    }

    const step = Math.ceil(window / MAX_POINTS);
    return {
      window,
      stepMinutes: step,
      series: [...byTarget.entries()]
        .map(([target, points]) => ({ target, points: downsample(points, step) }))
        .sort((a, b) => a.target.localeCompare(b.target)),
    };
  }

  @Get('summary')
  async summary() {
    const windows = { m5: 5, h1: 60, h24: 1440 };

    const entries = await Promise.all(
      Object.entries(windows).map(async ([key, minutes]) => {
        const rows = await this.prisma.trafficBucket.groupBy({
          by: ['target'],
          where: { bucketStart: { gte: new Date(Date.now() - minutes * MINUTE_MS) } },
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
