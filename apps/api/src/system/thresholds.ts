export type Band = 'ok' | 'warning' | 'critical';

export interface Thresholds {
  warnPercent: number;
  criticalPercent: number;
}

/** Which band a reading falls in. Critical wins when the two thresholds are equal. */
export function bandFor(percent: number, thresholds: Thresholds): Band {
  if (percent >= thresholds.criticalPercent) return 'critical';
  if (percent >= thresholds.warnPercent) return 'warning';
  return 'ok';
}

/**
 * Consecutive polls a reading must stay bad before it is worth telling anyone.
 *
 * `forMinutes: 0` means the first reading alerts. Anything else is rounded up, so a 5-minute
 * window on a 60-second interval is 5 polls and on a 90-second interval is 4 — never 3, which
 * would alert early and make the configured window a lie.
 */
export function pollsToSustain(forMinutes: number, intervalSeconds: number): number {
  if (forMinutes <= 0) return 1;
  return Math.max(1, Math.ceil((forMinutes * 60) / intervalSeconds));
}

/**
 * Tracks how long each metric has been out of band, across polls.
 *
 * The streak counts *consecutive bad readings*, not elapsed time: a poll that could not be taken
 * (agent unreachable) leaves the streak alone rather than counting as either good or bad, so a
 * flapping network cannot manufacture a sustained-CPU alert.
 */
export class SustainTracker {
  private readonly streaks = new Map<string, number>();

  /** Records a reading and returns whether it has now been bad for long enough to alert. */
  record(key: string, band: Band, required: number): boolean {
    if (band === 'ok') {
      this.streaks.delete(key);
      return false;
    }
    const streak = (this.streaks.get(key) ?? 0) + 1;
    this.streaks.set(key, streak);
    return streak >= required;
  }

  /** How many consecutive bad readings a key is on. */
  streak(key: string): number {
    return this.streaks.get(key) ?? 0;
  }

  clear(key: string): void {
    this.streaks.delete(key);
  }

  /** Drops streaks for keys that no longer exist, so a removed host cannot leak memory. */
  retain(keys: Set<string>): void {
    for (const key of this.streaks.keys()) {
      if (!keys.has(key)) this.streaks.delete(key);
    }
  }
}
