/**
 * Nearest-rank percentile over a sample of latencies.
 *
 * Nearest-rank (rather than interpolation) is what nginx/Prometheus users expect from a p95:
 * the value is always one that actually occurred.
 */
export function percentile(samples: number[], fraction: number): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const rank = Math.ceil(fraction * sorted.length);
  return sorted[Math.min(Math.max(rank, 1), sorted.length) - 1];
}
