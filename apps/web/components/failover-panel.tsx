'use client';

import type { FailoverStatus, FailoverTarget } from '@/lib/api';
import type { HostRole } from '@/lib/hosts';
import { cn } from '@/lib/utils';
import { CollapsibleCard } from './ui/card';
import { HostBadge } from './ui/host-badge';

function Side({ host, hostRole, serving }: { host: string; hostRole: HostRole; serving: boolean }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <HostBadge host={host} hostRole={hostRole} className={serving ? undefined : 'opacity-35'} />
      <span className={cn('text-xs', serving ? 'font-medium text-ink' : 'text-ink-muted')}>
        {serving ? 'Serving' : 'Standby'}
      </span>
    </span>
  );
}

function Target({ target }: { target: FailoverTarget }) {
  const onDr = target.servingFrom === 'dr';
  return (
    <li className="rounded-lg border border-hairline bg-raised p-3">
      <p className="font-mono text-[0.8125rem] break-all text-ink">{target.record}</p>
      <p className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1">
        <Side host={target.host} hostRole="primary" serving={!onDr} />
        <span aria-hidden className="text-ink-muted">
          ·
        </span>
        {target.drHost ? (
          <Side host={target.drHost} hostRole="standby" serving={onDr} />
        ) : (
          <span className={cn('text-xs', onDr ? 'font-medium text-ink' : 'text-ink-muted')}>
            DR {target.dr} {onDr ? 'serving' : 'standby'}
          </span>
        )}
      </p>
    </li>
  );
}

function describe(failover: FailoverStatus): string {
  const parts = [`${failover.mode} · a container down ${failover.downForSeconds}s`];
  if (failover.unreachableForSeconds !== null) {
    parts.push(`or its host silent ${failover.unreachableForSeconds}s`);
  }
  return `${parts.join(' ')} moves the record to DR`;
}

/** Which machine answers for each failover record right now. Hidden while failover is off. */
export function FailoverPanel({ failover }: { failover: FailoverStatus | null }) {
  if (!failover || failover.targets.length === 0) return null;
  return (
    <CollapsibleCard title="Failover" subtitle={describe(failover)}>
      <ul className="grid grid-cols-[minmax(0,1fr)] gap-3 p-4 sm:grid-cols-2 xl:grid-cols-3">
        {failover.targets.map((target) => (
          <Target key={target.record} target={target} />
        ))}
      </ul>
    </CollapsibleCard>
  );
}
