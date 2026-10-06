/**
 * Remembers since when each host has been unreachable, so a blip shorter than the grace is not
 * paged.
 *
 * Measured in time rather than failed polls because the container and resource pollers run on
 * different intervals: "two failures" is a minute for one and two minutes for the other. The
 * drops this exists for — the path between two servers going dark for 30–60 seconds — are a
 * matter of seconds, not of how often someone happened to ask.
 *
 * In memory on purpose: a restart forgets an outage in progress, which costs one grace period
 * of delay, not a missed alert.
 */
export class OutageClock {
  private readonly since = new Map<string, number>();

  constructor(private readonly graceMs: number) {}

  /** Records a failure. True once the host has been failing for at least the grace period. */
  failed(key: string): boolean {
    const now = Date.now();
    const since = this.since.get(key) ?? now;
    this.since.set(key, since);
    return now - since >= this.graceMs;
  }

  recovered(key: string): void {
    this.since.delete(key);
  }
}

/**
 * `String(error)` plus whatever the error was wrapping.
 *
 * Node's `fetch` reports every network failure as a bare `TypeError: fetch failed` and keeps the
 * part that tells them apart — a refused connection, a reset, a connect timeout, a DNS miss — on
 * `cause`. Without it, "which hop dropped" cannot be answered from the log at all.
 */
export function describeError(error: unknown): string {
  const text = String(error);
  if (!(error instanceof Error) || error.cause === undefined) return text;

  const { cause } = error;
  const code = (cause as { code?: unknown }).code;
  const detail = String(cause);
  return typeof code === 'string' && !detail.includes(code)
    ? `${text} (cause: ${detail} [${code}])`
    : `${text} (cause: ${detail})`;
}
