'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

export interface Overview {
  ssl: {
    enabled: boolean;
    total: number;
    expiringSoon: number;
    failing: number;
    soonest: { host: string; daysLeft: number | null } | null;
  };
  containers: { enabled: boolean; total: number; ok: number; failing: number };
  system: {
    enabled: boolean;
    total: number;
    failing: number;
    /** The busiest host, not an average: one struggling machine must not be averaged away. */
    cpuPercent: number | null;
    memoryPercent: number | null;
    fullestDisk: {
      host: string;
      path: string;
      percent: number;
      availableBytes: number;
    } | null;
  };
  traffic: {
    enabled: boolean;
    format: string;
    accessLogPath: string;
    linesRead: number;
    linesParsed: number;
    linesUnmatched: number;
    lastLineAt: string | null;
    tailing: boolean;
    targets: string[];
    requestsLast5m: number;
    errorsLast5m: number;
  };
  alerts: {
    active: number;
    critical: number;
    warning: number;
    recent: Alert[];
    channels: string[];
  };
  config: { path: string | null; loadedAt: string };
}

export interface Alert {
  id: number;
  kind: 'ssl' | 'container' | 'traffic' | 'system' | 'failover';
  targetKey: string;
  severity: 'critical' | 'warning' | 'info';
  title: string;
  message: string;
  fingerprint: string;
  state: string | null;
  createdAt: string;
  notifiedAt: string | null;
  resolvedAt: string | null;
  /** Set while notifications are suppressed. Always in the future when it is in force. */
  mutedUntil: string | null;
}

export interface CertStatus {
  id: number;
  host: string;
  port: number;
  /** The `hosts[].name` the certificate was read on, or "" when it was reached through DNS. */
  via: string;
  ok: boolean;
  issuer: string | null;
  subject: string | null;
  altNames: string | null;
  notAfter: string | null;
  daysLeft: number | null;
  error: string | null;
  checkedAt: string;
}

export interface ContainerStatus {
  id: number;
  /** `docker.hosts[].name`, or `local` for the default socket. */
  host: string;
  name: string;
  containerId: string;
  image: string;
  state: string;
  health: string;
  ok: boolean;
  startedAt: string | null;
  restartCount: number;
  failStreak: number;
  checkedAt: string;
}

export interface HostDisk {
  id: number;
  host: string;
  /** Mount point as the host sees it, e.g. `/` or `/var/lib/docker`. */
  path: string;
  device: string;
  fstype: string;
  totalBytes: number;
  usedBytes: number;
  availableBytes: number;
  percent: number;
  checkedAt: string;
}

export interface HostStatus {
  id: number;
  host: string;
  ok: boolean;
  error: string | null;
  /** Null for the host watchcat reads directly, without an agent. */
  agentVersion: string | null;
  hostname: string | null;
  uptimeSeconds: number | null;
  load1: number | null;
  load5: number | null;
  load15: number | null;
  cpuCount: number | null;
  /** Null on the first reading after a restart: usage is a delta between two polls. */
  cpuPercent: number | null;
  memoryTotalBytes: number | null;
  memoryAvailableBytes: number | null;
  memoryPercent: number | null;
  swapTotalBytes: number | null;
  swapFreeBytes: number | null;
  checkedAt: string;
  disks: HostDisk[];
}

export interface HostMetric {
  id: number;
  host: string;
  at: string;
  cpuPercent: number | null;
  memoryPercent: number | null;
  diskPercent: number | null;
  load1: number | null;
}

export interface TrafficPoint {
  t: number;
  requests: number;
  s2xx: number;
  s3xx: number;
  s4xx: number;
  s5xx: number;
  p95Ms: number;
}

export interface TrafficSeries {
  window: number;
  stepMinutes: number;
  /** The window actually queried, as ISO instants. */
  from: string;
  to: string;
  series: { target: string; points: TrafficPoint[] }[];
}

export interface TrafficSummaryWindow {
  requests: number;
  s4xx: number;
  s5xx: number;
  bytes: number;
  peakP95Ms: number;
}

export interface TrafficSummary {
  items: {
    target: string;
    m5?: TrafficSummaryWindow;
    h1?: TrafficSummaryWindow;
    h24?: TrafficSummaryWindow;
    /** Present instead of the three rolling windows when a date range was asked for. */
    range?: TrafficSummaryWindow;
  }[];
}

export interface FailoverTarget {
  record: string;
  host: string;
  drHost: string | null;
  containers: string[];
  drContainers: string[];
  primary: string;
  dr: string;
  /** Where watchcat last pointed the record. A change made by hand in Route53 shows at restart. */
  servingFrom: 'primary' | 'dr';
}

export interface FailoverStatus {
  mode: 'off' | 'suggest' | 'auto';
  downForSeconds: number;
  unreachableForSeconds: number | null;
  targets: FailoverTarget[];
}

export interface PollResult<T> {
  data: T | null;
  error: string | null;
  updatedAt: Date | null;
  refresh: () => void;
}

/**
 * Polls a JSON endpoint on an interval. `intervalMs` of 0 fetches once and stops, which is what
 * a panel showing a past date wants: that window is finished, and re-asking cannot change it.
 *
 * Deliberately a plain hook rather than a data library: the dashboard has four endpoints and
 * no cache invalidation to speak of, and every dependency here is one more thing between a
 * user and a working `docker compose up`.
 */
export function usePoll<T>(path: string, intervalMs = 10_000): PollResult<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const response = await fetch(path, { signal, cache: 'no-store' });
        if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
        const json = (await response.json()) as T;
        if (!mounted.current || signal?.aborted) return;
        setData(json);
        setError(null);
        setUpdatedAt(new Date());
      } catch (cause) {
        if (!mounted.current || signal?.aborted) return;
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    },
    [path],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    const timer =
      intervalMs > 0 ? setInterval(() => void load(controller.signal), intervalMs) : null;
    return () => {
      controller.abort();
      if (timer) clearInterval(timer);
    };
  }, [load, intervalMs]);

  // Callers use this after a POST that changes server state, so the panel updates immediately
  // instead of waiting out the interval.
  const refresh = useCallback(() => void load(), [load]);

  return { data, error, updatedAt, refresh };
}

/** Every POST route answers with a JSON object; callers that need nothing from it ignore it. */
export async function post<T = unknown>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method: 'POST',
    ...(body === undefined
      ? {}
      : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
  return (await response.json()) as T;
}

export async function del(path: string): Promise<void> {
  const response = await fetch(path, { method: 'DELETE' });
  if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
}
