/** The fields of a HostMetric row the charts actually plot. */
export interface MetricSample {
  id: number;
  host: string;
  at: Date;
  cpuPercent: number | null;
  memoryPercent: number | null;
  diskPercent: number | null;
  load1: number | null;
}

const MINUTE_MS = 60_000;

/** Null stays null; a real reading always wins over "no reading". */
function peak(current: number | null, next: number | null): number | null {
  if (next === null) return current;
  return current === null ? next : Math.max(current, next);
}

/**
 * Collapses per-poll samples into one point per `stepMinutes`, per host, so a range spanning
 * weeks stays a chart instead of 20,000 points per host.
 *
 * Each bucket keeps the **highest** reading in it, not the average. This chart is read to
 * answer "was this machine in trouble on the 3rd?", and a five-minute spike averaged into an
 * hour of calm answers no.
 */
export function downsampleMetrics(rows: MetricSample[], stepMinutes: number): MetricSample[] {
  if (stepMinutes <= 1) return rows;

  const stepMs = stepMinutes * MINUTE_MS;
  const buckets = new Map<string, MetricSample>();

  for (const row of rows) {
    const bucketStart = Math.floor(row.at.getTime() / stepMs) * stepMs;
    const key = `${row.host} ${bucketStart}`;
    const existing = buckets.get(key);

    if (!existing) {
      buckets.set(key, { ...row, at: new Date(bucketStart) });
      continue;
    }

    existing.cpuPercent = peak(existing.cpuPercent, row.cpuPercent);
    existing.memoryPercent = peak(existing.memoryPercent, row.memoryPercent);
    existing.diskPercent = peak(existing.diskPercent, row.diskPercent);
    existing.load1 = peak(existing.load1, row.load1);
  }

  return [...buckets.values()].sort((a, b) => a.at.getTime() - b.at.getTime());
}
