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
  kind: 'ssl' | 'container' | 'traffic';
  targetKey: string;
  severity: 'critical' | 'warning' | 'info';
  title: string;
  message: string;
  fingerprint: string;
  state: string | null;
  createdAt: string;
  notifiedAt: string | null;
  resolvedAt: string | null;
}

export interface CertStatus {
  id: number;
  host: string;
  port: number;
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
  }[];
}

export interface PollResult<T> {
  data: T | null;
  error: string | null;
  updatedAt: Date | null;
  refresh: () => void;
}

/**
 * Polls a JSON endpoint on an interval.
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
    const timer = setInterval(() => void load(controller.signal), intervalMs);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [load, intervalMs]);

  // Callers use this after a POST that changes server state, so the panel updates immediately
  // instead of waiting out the interval.
  const refresh = useCallback(() => void load(), [load]);

  return { data, error, updatedAt, refresh };
}

export async function post(path: string): Promise<void> {
  const response = await fetch(path, { method: 'POST' });
  if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
}

export async function del(path: string): Promise<void> {
  const response = await fetch(path, { method: 'DELETE' });
  if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
}
