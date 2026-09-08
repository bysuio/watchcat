'use client';

import { Cat, CircleAlert } from 'lucide-react';
import { AlertFeed } from '@/components/alert-feed';
import { CertTable } from '@/components/cert-table';
import { ContainerGrid } from '@/components/container-grid';
import { ResourcePanel } from '@/components/resource-panel';
import { StatTiles } from '@/components/stat-tiles';
import { TrafficPanel } from '@/components/traffic-panel';
import { type Overview, usePoll } from '@/lib/api';
import { formatSince } from '@/lib/utils';

export default function DashboardPage() {
  const { data: overview, error, updatedAt } = usePoll<Overview>('/api/overview', 10_000);

  return (
    <div className="mx-auto max-w-[90rem] px-4 py-6 sm:px-6 lg:py-8">
      <header className="mb-6 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-lg font-semibold tracking-tight text-ink">
            <Cat aria-hidden className="size-5 text-series-1" />
            watchcat
          </h1>
          <p className="mt-1 text-xs text-ink-muted">
            {overview?.config.path
              ? `Config: ${overview.config.path}`
              : 'Running with defaults — no watchcat.yml found'}
          </p>
        </div>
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
      </header>

      <main className="space-y-6">
        <StatTiles overview={overview} />
        <CertTable />
        <ContainerGrid />
        <ResourcePanel />
        <TrafficPanel overview={overview} />
        <AlertFeed />
      </main>

      <footer className="mt-10 text-center text-xs text-ink-muted">
        watchcat · configuration reloads on restart
      </footer>
    </div>
  );
}
