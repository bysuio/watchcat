export interface AccessLogEntry {
  at: Date;
  host?: string;
  method?: string;
  path?: string;
  status: number;
  bytes: number;
  /** Total request time in milliseconds, when the log format carries it. */
  latencyMs?: number;
  /** The upstream that served the request, e.g. `172.18.0.4:3000`. */
  upstream?: string;
}

export type LogParser = (line: string) => AccessLogEntry | null;

const MONTHS: Record<string, number> = {
  Jan: 0,
  Feb: 1,
  Mar: 2,
  Apr: 3,
  May: 4,
  Jun: 5,
  Jul: 6,
  Aug: 7,
  Sep: 8,
  Oct: 9,
  Nov: 10,
  Dec: 11,
};

/** `30/Aug/2026:12:34:56 +0900` — the Common Log Format timestamp. */
export function parseClfTime(value: string): Date | null {
  const match = /^(\d{2})\/([A-Za-z]{3})\/(\d{4}):(\d{2}):(\d{2}):(\d{2}) ([+-]\d{4})$/.exec(value);
  if (!match) return null;

  const month = MONTHS[match[2]];
  if (month === undefined) return null;

  const sign = match[7][0] === '-' ? -1 : 1;
  const offsetMinutes = sign * (Number(match[7].slice(1, 3)) * 60 + Number(match[7].slice(3, 5)));
  const utc = Date.UTC(
    Number(match[3]),
    month,
    Number(match[1]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6]),
  );
  return new Date(utc - offsetMinutes * 60_000);
}

function toNumber(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '' || value === '-') return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * `$upstream_addr` is a comma-separated list when nginx retried, and `-` when the request was
 * not proxied. The last entry is the server that actually answered.
 */
function lastUpstream(value: unknown): string | undefined {
  if (typeof value !== 'string' || value === '' || value === '-') return undefined;
  const parts = value
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p !== '' && p !== '-');
  return parts.at(-1);
}

function stripQuery(uri: string): string {
  const q = uri.indexOf('?');
  return q === -1 ? uri : uri.slice(0, q);
}

/** Parses the JSON log_format documented in docs/nginx.md. */
const parseJsonLine: LogParser = (line) => {
  if (line[0] !== '{') return null;

  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }

  const status = toNumber(raw.status);
  if (status === undefined) return null;

  const at = typeof raw.time === 'string' ? new Date(raw.time) : new Date();
  // $request_time is in seconds with millisecond resolution.
  const seconds = toNumber(raw.rt);

  return {
    at: Number.isNaN(at.getTime()) ? new Date() : at,
    host: typeof raw.host === 'string' && raw.host !== '-' ? raw.host : undefined,
    method: typeof raw.method === 'string' ? raw.method : undefined,
    path: typeof raw.uri === 'string' ? stripQuery(raw.uri) : undefined,
    status,
    bytes: toNumber(raw.bytes) ?? 0,
    latencyMs: seconds === undefined ? undefined : Math.round(seconds * 1000),
    upstream: lastUpstream(raw.upstream),
  };
};

const COMBINED = /^\S+ \S+ \S+ \[([^\]]+)\] "([A-Z]+) (\S+)(?: HTTP\/[\d.]+)?" (\d{3}) (\d+|-)/;

/**
 * Parses stock nginx `combined`.
 *
 * This format carries no `$host`, no `$upstream_addr` and no `$request_time`, so targets can
 * only be matched by `pathPrefix` and latency is unavailable. It exists as a fallback for
 * servers whose nginx config cannot be changed.
 */
const parseCombinedLine: LogParser = (line) => {
  const match = COMBINED.exec(line);
  if (!match) return null;

  return {
    at: parseClfTime(match[1]) ?? new Date(),
    method: match[2],
    path: stripQuery(match[3]),
    status: Number(match[4]),
    bytes: match[5] === '-' ? 0 : Number(match[5]),
  };
};

export function createParser(format: 'json' | 'combined'): LogParser {
  return format === 'json' ? parseJsonLine : parseCombinedLine;
}
