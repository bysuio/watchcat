'use client';

import { RefreshCw, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { type ContainerStatus, del, post, usePoll } from '@/lib/api';
import { formatSince, formatUptime } from '@/lib/utils';
import { ActionError, messageOf } from './ui/action-error';
import { Badge, type Tone } from './ui/badge';
import { Button } from './ui/button';
import { Card, CardHeader, Empty } from './ui/card';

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
  // host worth showing.
  const showHost = items.some((container) => container.host !== 'local');

  return (
    <Card>
      <CardHeader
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
      />
      {items.length === 0 ? (
        <Empty>No containers matched. Check `docker.include` and that the socket is mounted.</Empty>
      ) : (
        <ul className="grid gap-px bg-hairline sm:grid-cols-2 xl:grid-cols-3">
          {items.map((container) => {
            const status = stateTone(container);
            return (
              <li key={container.id} className="group bg-surface p-4">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="truncate font-medium text-ink" title={container.name}>
                      {showHost ? <span className="text-ink-muted">{container.host}/</span> : null}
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
                    onClick={() => void forget(container.host, container.name)}
                  >
                    <Trash2 aria-hidden className="size-3.5" />
                    Forget this container
                  </Button>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}
