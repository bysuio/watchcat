'use client';

import { BellOff, BellRing, Send, Trash2, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { type Alert, del, post, usePoll } from '@/lib/api';
import { type DateRange, formatRange, rangeParams } from '@/lib/range';
import { formatSince, formatUntil } from '@/lib/utils';
import { ActionError, messageOf } from './ui/action-error';
import { Badge, type Tone } from './ui/badge';
import { Button } from './ui/button';
import { CollapsibleCard, Empty } from './ui/card';

const SEVERITY_TONE: Record<Alert['severity'], Tone> = {
  critical: 'critical',
  warning: 'warning',
  info: 'good',
};

/** Offered mute lengths. Every one of them ends, so nothing can be silenced and forgotten. */
const MUTE_CHOICES: { label: string; minutes: number }[] = [
  { label: '1h', minutes: 60 },
  { label: '8h', minutes: 8 * 60 },
  { label: '24h', minutes: 24 * 60 },
  { label: '7d', minutes: 7 * 24 * 60 },
];

function isMuted(alert: Alert): boolean {
  return alert.mutedUntil !== null && new Date(alert.mutedUntil).getTime() > Date.now();
}

export function AlertFeed({ range }: { range: DateRange | null }) {
  // A finished window is asked for once and holds still; only the live feed keeps polling.
  // The limit is raised with it, because days of history through a 40-row window is a keyhole.
  const { data, refresh } = usePoll<{
    items: Alert[];
    activeCount: number;
    resolvedCount: number;
    channels: string[];
  }>(
    range ? `/api/alerts?${rangeParams(range)}&limit=200` : '/api/alerts?limit=40',
    range ? 0 : 10_000,
  );
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const sentTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The alert whose mute-duration choices are open. Only ever one at a time.
  const [choosingMute, setChoosingMute] = useState<number | null>(null);

  useEffect(
    () => () => {
      if (sentTimer.current) clearTimeout(sentTimer.current);
    },
    [],
  );

  async function sendTest() {
    setSending(true);
    setSent(null);
    setFailure(null);
    // Without this, a second click's confirmation is wiped by the first click's timeout still
    // counting down.
    if (sentTimer.current) clearTimeout(sentTimer.current);
    try {
      await post('/api/alerts/test');
      setSent('Test alert sent.');
      sentTimer.current = setTimeout(() => setSent(null), 5_000);
    } catch (cause) {
      setFailure(messageOf(cause));
    } finally {
      setSending(false);
      refresh();
    }
  }

  async function dismiss(path: string) {
    setFailure(null);
    try {
      await del(path);
      refresh();
    } catch (cause) {
      setFailure(messageOf(cause));
    }
  }

  async function mute(id: number, minutes: number) {
    setFailure(null);
    setChoosingMute(null);
    try {
      await post(`/api/alerts/${id}/mute`, { minutes });
      refresh();
    } catch (cause) {
      setFailure(messageOf(cause));
    }
  }

  const items = data?.items ?? [];
  const channels = data?.channels ?? [];
  const resolvedCount = data?.resolvedCount ?? 0;

  return (
    <CollapsibleCard
      title="Alerts"
      subtitle={
        channels.length > 0 ? (
          `Notifying ${channels.join(' and ')}`
        ) : (
          <span className="text-warning">
            No channel configured — alerts are recorded but not sent
          </span>
        )
      }
      action={
        <div className="flex items-center gap-2">
          {sent ? <span className="text-xs text-good">{sent}</span> : null}
          <ActionError message={failure} />
          <Button
            variant="ghost"
            onClick={() => void dismiss('/api/alerts/resolved')}
            disabled={resolvedCount === 0}
            title="Remove every resolved alert from the history"
          >
            <Trash2 aria-hidden className="size-3.5" />
            Clear resolved
          </Button>
          <Button onClick={sendTest} disabled={sending || channels.length === 0}>
            <Send aria-hidden className="size-3.5" />
            Test alert
          </Button>
        </div>
      }
    >
      {items.length === 0 ? (
        <Empty>
          <BellRing aria-hidden className="mx-auto mb-2 size-5 opacity-40" />
          {range ? `Nothing fired on ${formatRange(range)}.` : 'Nothing has fired yet.'}
        </Empty>
      ) : (
        <ul className="divide-y divide-hairline/60">
          {items.map((alert) => (
            <li key={alert.id} className="flex gap-3 px-4 py-3">
              <Badge tone={alert.resolvedAt ? 'good' : SEVERITY_TONE[alert.severity]}>
                {alert.resolvedAt ? 'resolved' : alert.severity}
              </Badge>
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium text-ink">{alert.title}</p>
                <p className="mt-0.5 line-clamp-2 text-xs whitespace-pre-line text-ink-2">
                  {alert.message}
                </p>
                <p className="mt-1 text-xs text-ink-muted">
                  {alert.kind} · {alert.targetKey} · {formatSince(alert.createdAt)}
                  {alert.notifiedAt ? '' : ' · not delivered'}
                </p>
                {isMuted(alert) ? (
                  <p className="mt-1.5 flex items-center gap-1.5 text-xs text-ink-muted">
                    <BellOff aria-hidden className="size-3.5 shrink-0" />
                    Muted for {formatUntil(alert.mutedUntil)} — still being checked
                    <Button
                      variant="ghost"
                      onClick={() => void dismiss(`/api/alerts/${alert.id}/mute`)}
                    >
                      Unmute
                    </Button>
                  </p>
                ) : null}
                {choosingMute === alert.id ? (
                  <p className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs text-ink-muted">
                    Stop notifying for
                    {MUTE_CHOICES.map((choice) => (
                      <Button
                        key={choice.minutes}
                        onClick={() => void mute(alert.id, choice.minutes)}
                      >
                        {choice.label}
                      </Button>
                    ))}
                    <Button variant="ghost" onClick={() => setChoosingMute(null)}>
                      Cancel
                    </Button>
                  </p>
                ) : null}
              </div>
              {alert.resolvedAt ? (
                <button
                  type="button"
                  aria-label="Dismiss alert"
                  title="Dismiss"
                  className="self-start rounded p-1 text-ink-muted hover:bg-hairline hover:text-ink"
                  onClick={() => void dismiss(`/api/alerts/${alert.id}`)}
                >
                  <X aria-hidden className="size-3.5" />
                </button>
              ) : isMuted(alert) ? null : (
                <button
                  type="button"
                  aria-label="Mute alert"
                  title="Stop notifying about this — the check keeps running"
                  className="self-start rounded p-1 text-ink-muted hover:bg-hairline hover:text-ink"
                  onClick={() => setChoosingMute(choosingMute === alert.id ? null : alert.id)}
                >
                  <BellOff aria-hidden className="size-3.5" />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </CollapsibleCard>
  );
}
