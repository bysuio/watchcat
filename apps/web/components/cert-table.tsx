'use client';

import { RefreshCw } from 'lucide-react';
import { useState } from 'react';
import { type CertStatus, post, usePoll } from '@/lib/api';
import type { HostRole } from '@/lib/hosts';
import { formatDate, formatSince } from '@/lib/utils';
import { ActionError, messageOf } from './ui/action-error';
import { Badge, type Tone } from './ui/badge';
import { Button } from './ui/button';
import { CollapsibleCard, Empty } from './ui/card';
import { HostBadge } from './ui/host-badge';

/** How far out the remaining-life bar is drawn full. A 90-day cert is a full bar. */
const BAR_SCALE_DAYS = 90;

function toneFor(cert: CertStatus): { tone: Tone; label: string } {
  // No expiry at all: the host was unreachable, or answered without a usable certificate. The
  // error text below the badge says which. Checked first, because it also carries an `error`.
  if (cert.daysLeft === null) return { tone: 'critical', label: 'Check failed' };
  if (cert.daysLeft <= 0) return { tone: 'critical', label: 'Expired' };
  if (cert.error && !cert.ok) return { tone: 'critical', label: 'Not trusted' };
  if (cert.daysLeft <= 7) return { tone: 'critical', label: `${cert.daysLeft}d left` };
  if (cert.daysLeft <= 30) return { tone: 'warning', label: `${cert.daysLeft}d left` };
  return { tone: 'good', label: 'Valid' };
}

const BAR_COLOR: Record<Tone, string> = {
  good: 'var(--good)',
  warning: 'var(--warning)',
  serious: 'var(--serious)',
  critical: 'var(--critical)',
  neutral: 'var(--ink-muted)',
};

/**
 * `host` comes from the switcher at the top of the page. A certificate belongs to a host only
 * when it was read on that host (`ssl.targets[].hosts`); one read through DNS shows under All.
 */
export function CertTable({ host, roles }: { host: string | null; roles: Map<string, HostRole> }) {
  const { data, refresh } = usePoll<{ items: CertStatus[]; lastRunAt: string | null }>(
    '/api/ssl',
    30_000,
  );
  const [checking, setChecking] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  async function checkNow() {
    setChecking(true);
    setFailure(null);
    try {
      await post('/api/ssl/check');
      refresh();
    } catch (cause) {
      setFailure(messageOf(cause));
    } finally {
      setChecking(false);
    }
  }

  const all = data?.items ?? [];
  const items = host === null ? all : all.filter((cert) => cert.via === host);

  return (
    <CollapsibleCard
      title="TLS certificates"
      subtitle={`Last checked ${formatSince(data?.lastRunAt)}`}
      action={
        <div className="flex items-center gap-2">
          <ActionError message={failure} />
          <Button onClick={checkNow} disabled={checking}>
            <RefreshCw aria-hidden className={checking ? 'size-3.5 animate-spin' : 'size-3.5'} />
            {checking ? 'Checking' : 'Check now'}
          </Button>
        </div>
      }
    >
      {all.length === 0 ? (
        <Empty>No certificates configured. Add hosts under `ssl.targets` in watchcat.yml.</Empty>
      ) : items.length === 0 ? (
        <Empty>
          No certificate is checked on {host}. Give an <code>ssl.targets</code> entry{' '}
          <code>hosts: [{host}]</code> to read it there.
        </Empty>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[46rem] text-sm">
            <thead>
              <tr className="border-b border-hairline text-left text-xs text-ink-muted">
                <th className="px-4 py-2 font-medium">Host</th>
                <th className="px-4 py-2 font-medium">Remaining</th>
                <th className="px-4 py-2 font-medium">Expires</th>
                <th className="px-4 py-2 font-medium">Issuer</th>
                <th className="px-4 py-2 font-medium">Status</th>
              </tr>
            </thead>
            <tbody>
              {items.map((cert) => {
                const status = toneFor(cert);
                const days = cert.daysLeft ?? 0;
                const width = Math.max(0, Math.min(100, (days / BAR_SCALE_DAYS) * 100));

                return (
                  <tr key={cert.id} className="border-b border-hairline/60 last:border-0">
                    <td className="px-4 py-2.5">
                      <div className="flex items-center gap-2 font-medium text-ink">
                        {cert.via ? (
                          <HostBadge host={cert.via} hostRole={roles.get(cert.via) ?? null} />
                        ) : (
                          <span className="text-xs font-normal text-ink-muted">DNS</span>
                        )}
                        {cert.host}
                      </div>
                      {cert.port !== 443 ? (
                        <div className="text-xs text-ink-muted tabular">port {cert.port}</div>
                      ) : null}
                    </td>
                    <td className="px-4 py-2.5">
                      <div className="flex items-center gap-2">
                        <div className="h-1.5 w-24 overflow-hidden rounded-full bg-ink/8">
                          <div
                            className="h-full rounded-full"
                            style={{ width: `${width}%`, background: BAR_COLOR[status.tone] }}
                          />
                        </div>
                        <span className="tabular text-xs text-ink-2">
                          {cert.daysLeft === null ? '—' : `${cert.daysLeft}d`}
                        </span>
                      </div>
                    </td>
                    <td className="px-4 py-2.5 tabular text-ink-2">{formatDate(cert.notAfter)}</td>
                    <td
                      className="max-w-[16rem] truncate px-4 py-2.5 text-ink-2"
                      title={cert.issuer ?? ''}
                    >
                      {cert.issuer ?? '—'}
                    </td>
                    <td className="px-4 py-2.5">
                      <Badge tone={status.tone}>{status.label}</Badge>
                      {cert.error ? (
                        <div
                          className="mt-1 max-w-[14rem] truncate text-xs text-ink-muted"
                          title={cert.error}
                        >
                          {cert.error}
                        </div>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </CollapsibleCard>
  );
}
