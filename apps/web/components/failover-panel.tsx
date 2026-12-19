'use client';

import { ArrowLeftRight } from 'lucide-react';
import { useState } from 'react';
import { type FailoverStatus, type FailoverTarget, post } from '@/lib/api';
import type { HostRole } from '@/lib/hosts';
import { cn } from '@/lib/utils';
import { ActionError, messageOf } from './ui/action-error';
import { Button } from './ui/button';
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

/**
 * Moves the record by hand, the same as the Discord buttons. It asks once more before acting:
 * the change reaches every visitor within the TTL. The reply is the server's own wording — a
 * refused fail-back says why — and the status above is re-read so it shows where DNS now is.
 */
function Move({ target, onMoved }: { target: FailoverTarget; onMoved: () => void }) {
  const onDr = target.servingFrom === 'dr';
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reply, setReply] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  const label = onDr ? `Fail back to ${target.host}` : `Switch to ${target.drHost ?? 'DR'}`;
  const move = async () => {
    setBusy(true);
    setReply(null);
    setFailure(null);
    try {
      const path = `/api/failover/${encodeURIComponent(target.record)}/${onDr ? 'fail-back' : 'switch'}`;
      const { message } = await post<{ message: string }>(path);
      // Written for Discord, where ** is bold.
      setReply(message.replaceAll('**', ''));
      onMoved();
    } catch (cause) {
      setFailure(messageOf(cause));
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  };

  return (
    <div className="mt-3 space-y-2">
      {confirming ? (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-ink-2">
            Point {target.record} at {onDr ? target.primary : target.dr}?
          </span>
          <Button variant="solid" onClick={() => void move()} disabled={busy}>
            {busy ? 'Moving' : 'Confirm'}
          </Button>
          <Button variant="ghost" onClick={() => setConfirming(false)} disabled={busy}>
            Cancel
          </Button>
        </div>
      ) : (
        <Button className="-ml-0.5" onClick={() => setConfirming(true)}>
          <ArrowLeftRight aria-hidden className="size-3.5" />
          {label}
        </Button>
      )}
      <ActionError message={failure} />
      {reply ? (
        <p className="text-xs [overflow-wrap:anywhere] text-ink-2" role="status">
          {reply}
        </p>
      ) : null}
    </div>
  );
}

function Target({ target, onMoved }: { target: FailoverTarget; onMoved: () => void }) {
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
      <Move target={target} onMoved={onMoved} />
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
export function FailoverPanel({
  failover,
  onMoved,
}: {
  failover: FailoverStatus | null;
  onMoved: () => void;
}) {
  if (!failover || failover.targets.length === 0) return null;
  return (
    <CollapsibleCard title="Failover" subtitle={describe(failover)}>
      <ul className="grid grid-cols-[minmax(0,1fr)] gap-3 p-4 sm:grid-cols-2 xl:grid-cols-3">
        {failover.targets.map((target) => (
          <Target key={target.record} target={target} onMoved={onMoved} />
        ))}
      </ul>
    </CollapsibleCard>
  );
}
