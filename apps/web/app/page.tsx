'use client';

import { Cat, CircleAlert, History } from 'lucide-react';
import { useSearchParams } from 'next/navigation';
import { Suspense, useCallback } from 'react';
import { AlertFeed } from '@/components/alert-feed';
import { CertTable } from '@/components/cert-table';
import { ContainerGrid } from '@/components/container-grid';
import { FailoverPanel } from '@/components/failover-panel';
import { HostSwitcher } from '@/components/host-switcher';
import { RangePicker } from '@/components/range-picker';
import { ResourcePanel } from '@/components/resource-panel';
import { StatTiles } from '@/components/stat-tiles';
import { TrafficPanel } from '@/components/traffic-panel';
import { type FailoverStatus, type Overview, usePoll } from '@/lib/api';
import { hostRoles } from '@/lib/hosts';
import { type DateRange, formatRange, readRange } from '@/lib/range';
import { formatSince } from '@/lib/utils';

function Title() {
  return (
    <h1 className="flex items-center gap-2 text-lg font-semibold tracking-tight text-ink">
      <Cat aria-hidden className="size-5 text-series-1" />
      watchcat
    </h1>
  );
}

function Dashboard() {
  // The URL is the range, rather than a copy of state kept beside it: a window worth talking
  // about can be pasted to someone else, and Back returns to the previous one on its own.
  const params = useSearchParams();
  const range = readRange(params.get('from'), params.get('to'));

  const chooseRange = useCallback((next: DateRange | null) => {
    const query = new URLSearchParams(window.location.search);
    if (next) {
      query.set('from', next.from);
      query.set('to', next.to);
    } else {
      query.delete('from');
      query.delete('to');
    }
    // pushState rather than replaceState, so Back walks out of a date the way it walked in.
    // Next's router picks these up, which is what keeps useSearchParams in step.
    const search = query.toString();
    window.history.pushState(null, '', search ? `?${search}` : window.location.pathname);
  }, []);

  // The host, like the range, lives in the URL: "TK only" is a view worth linking to.
  const host = params.get('host');
  const chooseHost = useCallback((next: string | null) => {
    const query = new URLSearchParams(window.location.search);
    if (next) query.set('host', next);
    else query.delete('host');
    const search = query.toString();
    window.history.pushState(null, '', search ? `?${search}` : window.location.pathname);
  }, []);

  const { data: overview, error, updatedAt } = usePoll<Overview>('/api/overview', 10_000);
  const { data: failover, refresh: refreshFailover } = usePoll<FailoverStatus>(
    '/api/failover',
    15_000,
  );
  const roles = hostRoles(failover);

  return (
    <div className="mx-auto max-w-[90rem] px-4 py-6 sm:px-6 lg:py-8">
      <header className="mb-6 flex flex-wrap items-end justify-between gap-3">
        <div>
          <Title />
          <p className="mt-1 text-xs [overflow-wrap:anywhere] text-ink-muted">
            {overview?.config.path
              ? `Config: ${overview.config.path}`
              : 'Running with defaults — no watchcat.yml found'}
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-2">
          <RangePicker range={range} onChange={chooseRange} />
          <p className="text-xs text-ink-muted">
            {error ? (
              <span className="inline-flex items-center gap-1.5 text-critical">
                <CircleAlert aria-hidden className="size-3.5" />
                API unreachable: {error}
              </span>
            ) : (
              `Updated ${formatSince(updatedAt?.toISOString())}`
            )}
          </p>
        </div>
      </header>

      <main className="space-y-6">
        {range ? (
          <p className="flex items-start gap-2 rounded-xl border border-hairline bg-surface px-4 py-3 text-xs text-ink-2">
            <History aria-hidden className="mt-px size-3.5 shrink-0 text-ink-muted" />
            <span>
              Showing <span className="font-medium text-ink">{formatRange(range)}</span> — request
              traffic, the host charts and the alert feed cover those days and have stopped
              refreshing. Certificates, containers and the host meters keep no history, so they
              still show the current state.
            </span>
          </p>
        ) : null}
        <StatTiles overview={overview} />
        <FailoverPanel failover={failover} onMoved={refreshFailover} />
        <HostSwitcher roles={roles} selected={host} onSelect={chooseHost} />
        <CertTable host={host} roles={roles} />
        <ContainerGrid host={host} failover={failover} roles={roles} />
        <ResourcePanel range={range} host={host} roles={roles} />
        <TrafficPanel overview={overview} range={range} host={host} />
        <AlertFeed range={range} />
      </main>

      <footer className="mt-10 text-center text-xs text-ink-muted">
        watchcat · configuration reloads on restart
      </footer>
    </div>
  );
}

export default function DashboardPage() {
  // useSearchParams opts the tree out of prerendering, so the built HTML is this header alone
  // and the panels arrive on hydration — which is when their data could be fetched anyway.
  return (
    <Suspense
      fallback={
        <div className="mx-auto max-w-[90rem] px-4 py-6 sm:px-6 lg:py-8">
          <Title />
        </div>
      }
    >
      <Dashboard />
    </Suspense>
  );
}
