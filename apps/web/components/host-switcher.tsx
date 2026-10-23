'use client';

import type { ReactNode } from 'react';
import { type ContainerStatus, type HostStatus, usePoll } from '@/lib/api';
import { type HostRole, orderHosts } from '@/lib/hosts';
import { cn } from '@/lib/utils';
import { HostBadge, RoleTag } from './ui/host-badge';

const PRESSED: Record<NonNullable<HostRole> | 'none', string> = {
  primary: 'border-host-primary ring-1 ring-host-primary',
  standby: 'border-host-standby ring-1 ring-host-standby',
  none: 'border-series-1 ring-1 ring-series-1',
};

function Choice({
  pressed,
  hostRole: role,
  onClick,
  badge,
  title,
  detail,
}: {
  pressed: boolean;
  hostRole: HostRole;
  onClick: () => void;
  badge: ReactNode;
  title: ReactNode;
  detail: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={onClick}
      className={cn(
        'flex min-h-14 items-center gap-3 rounded-xl border border-hairline bg-surface px-3 py-2 text-left transition-colors hover:bg-ink/5',
        'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-series-1',
        pressed && PRESSED[role ?? 'none'],
      )}
    >
      {badge}
      <span className="min-w-0">
        <span className="flex flex-wrap items-center gap-1.5 text-sm font-semibold text-ink">
          {title}
        </span>
        <span className="block text-xs text-ink-muted">{detail}</span>
      </span>
    </button>
  );
}

function percent(value: number | null): string {
  return value === null ? '—' : `${Math.round(value)}%`;
}

/**
 * Picks the host the page shows. Each choice carries that host's headline numbers, so the bar
 * itself says which machine needs a look before anything is picked.
 */
export function HostSwitcher({
  roles,
  selected,
  onSelect,
}: {
  roles: Map<string, HostRole>;
  selected: string | null;
  onSelect: (host: string | null) => void;
}) {
  const { data: containers } = usePoll<{ items: ContainerStatus[] }>('/api/containers', 10_000);
  const { data: system } = usePoll<{ items: HostStatus[] }>('/api/system', 15_000);

  const items = containers?.items ?? [];
  const statuses = new Map((system?.items ?? []).map((status) => [status.host, status]));
  const hosts = orderHosts([...items.map((c) => c.host), ...statuses.keys()], roles);
  // One machine, or only the default socket: there is nothing to switch between.
  if (hosts.length < 2) return null;

  return (
    <fieldset
      aria-label="Show host"
      className="m-0 grid min-w-0 gap-2 border-0 px-0 bg-plane py-2 sm:grid-cols-[repeat(auto-fit,minmax(14rem,1fr))] md:sticky md:top-[env(safe-area-inset-top,0px)] md:z-10"
    >
      <Choice
        pressed={selected === null}
        hostRole={null}
        onClick={() => onSelect(null)}
        badge={<HostBadge host="ALL" hostRole={null} size="lg" />}
        title="All hosts"
        detail={`${items.length} containers · ${hosts.length} hosts`}
      />
      {hosts.map((host) => {
        const on = items.filter((c) => c.host === host);
        const failing = on.filter((c) => !c.ok).length;
        const status = statuses.get(host);
        const role = roles.get(host) ?? null;
        return (
          <Choice
            key={host}
            pressed={selected === host}
            hostRole={role}
            onClick={() => onSelect(host)}
            badge={<HostBadge host={host} hostRole={role} size="lg" />}
            title={
              <>
                {host} <RoleTag hostRole={role} />
              </>
            }
            detail={
              <>
                {on.length - failing}/{on.length} up
                {failing > 0 ? <span className="text-critical"> · {failing} failing</span> : null}
                {status && !status.ok ? (
                  <span className="text-critical"> · unreachable</span>
                ) : status ? (
                  ` · CPU ${percent(status.cpuPercent)} · Mem ${percent(status.memoryPercent)}`
                ) : null}
              </>
            }
          />
        );
      })}
    </fieldset>
  );
}
