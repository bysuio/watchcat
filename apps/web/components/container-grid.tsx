'use client';

import { ChevronDown, RefreshCw, Search, Server, Trash2 } from 'lucide-react';
import { useId, useState } from 'react';
import { type ContainerStatus, del, post, usePoll } from '@/lib/api';
import { groupByHost, type HostGroup, matchesQuery } from '@/lib/containers';
import { cn, formatSince, formatUptime } from '@/lib/utils';
import { ActionError, messageOf } from './ui/action-error';
import { Badge, type Tone } from './ui/badge';
import { Button } from './ui/button';
import { CollapsibleCard, Empty } from './ui/card';

function stateTone(container: ContainerStatus): { tone: Tone; label: string } {
  if (container.state === 'missing') return { tone: 'critical', label: 'Missing' };
  if (container.state !== 'running') return { tone: 'critical', label: container.state };
  if (container.health === 'unhealthy') return { tone: 'critical', label: 'Unhealthy' };
  if (container.health === 'starting') return { tone: 'warning', label: 'Starting' };
  if (container.health === 'healthy') return { tone: 'good', label: 'Healthy' };
  return { tone: 'good', label: 'Running' };
}

export function ContainerGrid() {
  const { data, refresh } = usePoll<{ items: ContainerStatus[]; lastRunAt: string | null }>(
    '/api/containers',
    10_000,
  );
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [hostFilter, setHostFilter] = useState<string | null>(null);
  // Collapsed rather than expanded, so a host that appears later starts open like the rest.
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());

  // A search that leaves its matches folded away is worse than losing the fold state, so the
  // first keystroke unfolds everything. Folding a host back up during the search still sticks.
  function updateQuery(next: string) {
    if (query.trim() === '' && next.trim() !== '') setCollapsed(new Set());
    setQuery(next);
  }

  function toggleHost(host: string) {
    setCollapsed((current) => {
      const next = new Set(current);
      if (!next.delete(host)) next.add(host);
      return next;
    });
  }

  async function pollNow() {
    setBusy(true);
    setFailure(null);
    try {
      await post('/api/containers/poll');
      refresh();
    } catch (cause) {
      setFailure(messageOf(cause));
    } finally {
      setBusy(false);
    }
  }

  async function forget(host: string, name: string) {
    setFailure(null);
    try {
      await del(`/api/containers/${encodeURIComponent(host)}/${encodeURIComponent(name)}`);
      refresh();
    } catch (cause) {
      setFailure(messageOf(cause));
    }
  }

  const items = data?.items ?? [];
  // The default socket is stored as `local`; only a configured `docker.hosts` list makes the
  // host worth showing, and worth grouping and filtering by.
  const showHost = items.some((container) => container.host !== 'local');
  const hosts = groupByHost(items);
  // A host removed from the config takes its chip with it; the filter must not outlive the chip.
  const activeHost = hosts.some((group) => group.host === hostFilter) ? hostFilter : null;
  const visible = items.filter(
    (container) =>
      (activeHost === null || container.host === activeHost) && matchesQuery(container, query),
  );
  const groups = groupByHost(visible);

  return (
    <CollapsibleCard
      title="Containers"
      subtitle={`Last polled ${formatSince(data?.lastRunAt)}`}
      action={
        <div className="flex items-center gap-2">
          <ActionError message={failure} />
          <Button onClick={pollNow} disabled={busy}>
            <RefreshCw aria-hidden className={busy ? 'size-3.5 animate-spin' : 'size-3.5'} />
            {busy ? 'Polling' : 'Poll now'}
          </Button>
        </div>
      }
    >
      {items.length === 0 ? (
        <Empty>No containers matched. Check `docker.include` and that the socket is mounted.</Empty>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2 border-b border-hairline px-4 py-2">
            <label className="relative min-w-48 flex-1">
              <Search
                aria-hidden
                className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-muted"
              />
              <input
                type="search"
                value={query}
                onChange={(event) => updateQuery(event.target.value)}
                placeholder={
                  showHost ? 'Search by name, image, or host' : 'Search by name or image'
                }
                aria-label="Search containers"
                className="h-8 w-full rounded-md border border-hairline bg-transparent pr-2 pl-8 text-xs text-ink placeholder:text-ink-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-series-1"
              />
            </label>
            {showHost ? (
              <fieldset className="flex flex-wrap items-center gap-1">
                <legend className="sr-only">Filter by host</legend>
                <Button active={activeHost === null} onClick={() => setHostFilter(null)}>
                  All
                  <span className="tabular text-ink-muted">{items.length}</span>
                </Button>
                {hosts.map((group) => (
                  <Button
                    key={group.host}
                    active={activeHost === group.host}
                    onClick={() => setHostFilter(group.host)}
                  >
                    {group.host}
                    <span className="tabular text-ink-muted">{group.items.length}</span>
                    {group.failing > 0 ? (
                      <span className="tabular text-critical">· {group.failing} failing</span>
                    ) : null}
                  </Button>
                ))}
              </fieldset>
            ) : null}
          </div>

          {visible.length === 0 ? (
            <Empty>
              No containers match “{query.trim()}”{activeHost ? ` on ${activeHost}` : ''}.
            </Empty>
          ) : showHost ? (
            <div className="divide-y divide-hairline">
              {groups.map((group) => (
                <HostSection
                  key={group.host}
                  group={group}
                  open={!collapsed.has(group.host)}
                  onToggle={() => toggleHost(group.host)}
                  onForget={forget}
                />
              ))}
            </div>
          ) : (
            <ContainerList items={visible} onForget={forget} />
          )}
        </>
      )}
    </CollapsibleCard>
  );
}

function HostSection({
  group,
  open,
  onToggle,
  onForget,
}: {
  group: HostGroup;
  open: boolean;
  onToggle: () => void;
  onForget: (host: string, name: string) => Promise<void>;
}) {
  const bodyId = useId();

  return (
    <section aria-label={`Containers on ${group.host}`}>
      <h3
        className={cn(
          'bg-plane/60 text-xs font-medium text-ink-2',
          open && 'border-b border-hairline',
        )}
      >
        <button
          type="button"
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={onToggle}
          className="flex w-full items-center gap-2 px-4 py-1.5 text-left transition-colors hover:bg-ink/5 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-series-1"
        >
          <ChevronDown
            aria-hidden
            className={cn(
              'size-3.5 shrink-0 text-ink-muted transition-transform',
              !open && '-rotate-90',
            )}
          />
          <Server aria-hidden className="size-3.5 text-ink-muted" />
          {group.host}
          <span className="tabular text-ink-muted">
            {group.items.length} {group.items.length === 1 ? 'container' : 'containers'}
          </span>
          {group.failing > 0 ? (
            <Badge tone="critical" icon={false}>
              {group.failing} failing
            </Badge>
          ) : null}
        </button>
      </h3>
      <div id={bodyId}>
        {open ? <ContainerList items={group.items} onForget={onForget} /> : null}
      </div>
    </section>
  );
}

function ContainerList({
  items,
  onForget,
}: {
  items: ContainerStatus[];
  onForget: (host: string, name: string) => Promise<void>;
}) {
  return (
    <ul className="grid gap-px bg-hairline sm:grid-cols-2 xl:grid-cols-3">
      {items.map((container) => {
        const status = stateTone(container);
        return (
          <li key={container.id} className="group bg-surface p-4">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="truncate font-medium text-ink" title={container.name}>
                  {container.name}
                </p>
                <p className="truncate text-xs text-ink-muted" title={container.image}>
                  {container.image}
                </p>
              </div>
              <Badge tone={status.tone}>{status.label}</Badge>
            </div>

            <dl className="mt-3 grid grid-cols-3 gap-2 text-xs">
              <div>
                <dt className="text-ink-muted">Uptime</dt>
                <dd className="tabular text-ink-2">
                  {container.state === 'running' ? formatUptime(container.startedAt) : '—'}
                </dd>
              </div>
              <div>
                <dt className="text-ink-muted">Restarts</dt>
                <dd className="tabular text-ink-2">{container.restartCount}</dd>
              </div>
              <div>
                <dt className="text-ink-muted">Checked</dt>
                <dd className="text-ink-2">{formatSince(container.checkedAt)}</dd>
              </div>
            </dl>

            {container.state === 'missing' ? (
              <Button
                variant="ghost"
                className="mt-2 -ml-2"
                onClick={() => void onForget(container.host, container.name)}
              >
                <Trash2 aria-hidden className="size-3.5" />
                Forget this container
              </Button>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
