'use client';

import { Cpu, HardDrive, MemoryStick, RefreshCw } from 'lucide-react';
import { useState } from 'react';
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, XAxis, YAxis } from 'recharts';
import { type HostMetric, type HostStatus, post, usePoll } from '@/lib/api';
import { type HostRole, orderHosts } from '@/lib/hosts';
import { type DateRange, formatRange, historyQuery, spansDays } from '@/lib/range';
import { formatBytes, formatSince } from '@/lib/utils';
import { ActionError, messageOf } from './ui/action-error';
import { Badge, type Tone } from './ui/badge';
import { Button } from './ui/button';
import { CollapsibleCard, Empty } from './ui/card';
import { HostBadge, RoleTag } from './ui/host-badge';

interface Band {
  warnPercent: number;
  criticalPercent: number;
}

interface SystemResponse {
  items: HostStatus[];
  thresholds: { cpu: Band; memory: Band; disk: Band };
  lastRunAt: string | null;
  hosts: number;
}

const HISTORY_MINUTES = 180;

const TONE_TEXT: Record<Tone, string> = {
  good: 'text-good',
  warning: 'text-warning',
  serious: 'text-serious',
  critical: 'text-critical',
  neutral: 'text-ink',
};

const TONE_BAR: Record<Tone, string> = {
  good: 'bg-good',
  warning: 'bg-warning',
  serious: 'bg-serious',
  critical: 'bg-critical',
  neutral: 'bg-ink/30',
};

/** The same bands the alert rules use, so the colour changes exactly when watchcat would page. */
function toneFor(percent: number | null, band: Band): Tone {
  if (percent === null) return 'neutral';
  if (percent >= band.criticalPercent) return 'critical';
  if (percent >= band.warnPercent) return 'warning';
  return 'good';
}

const TONE_WORD: Record<Tone, string> = {
  good: 'OK',
  warning: 'High',
  serious: 'High',
  critical: 'Critical',
  neutral: 'No reading',
};

/**
 * One measurement as a number, a word and a bar.
 *
 * The word matters: the bar and the figure are both coloured, and colour alone would leave a
 * red/green reader with no way to tell 88% from 8%.
 */
function Meter({
  icon: Icon,
  label,
  percent,
  tone,
  caption,
}: {
  icon: typeof Cpu;
  label: string;
  percent: number | null;
  tone: Tone;
  caption: string;
}) {
  return (
    <div>
      <div className="flex items-baseline justify-between gap-2">
        <span className="flex items-center gap-1.5 text-xs font-medium text-ink-2">
          <Icon aria-hidden className="size-3.5" />
          {label}
        </span>
        <span className={`tabular text-sm font-semibold ${TONE_TEXT[tone]}`}>
          {percent === null ? '—' : `${percent.toFixed(1)}%`}
        </span>
      </div>
      <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-ink/8">
        <div
          className={`h-full rounded-full ${TONE_BAR[tone]}`}
          style={{ width: `${percent ?? 0}%` }}
        />
      </div>
      <p className="mt-1 text-xs text-ink-muted">
        <span className={TONE_TEXT[tone]}>{TONE_WORD[tone]}</span>
        {caption ? ` · ${caption}` : ''}
      </p>
    </div>
  );
}

const AXIS = {
  tick: { fill: 'var(--ink-muted)', fontSize: 11 },
  tickLine: false,
  stroke: 'var(--axis)',
} as const;

/** Recharts replays its draw-in on every poll; without this the chart flickers every 15s. */
const NO_ANIMATION = { isAnimationActive: false } as const;

/** A clock alone cannot place a point once the window covers more than one day. */
function tickFormatter(multiDay: boolean): (t: number) => string {
  return (t) =>
    new Date(t).toLocaleString([], {
      hour: '2-digit',
      minute: '2-digit',
      ...(multiDay ? { month: 'numeric', day: 'numeric' } : {}),
    });
}

function Sparkline({
  title,
  points,
  dataKey,
  multiDay,
}: {
  title: string;
  points: { t: number; cpuPercent: number | null; memoryPercent: number | null }[];
  dataKey: 'cpuPercent' | 'memoryPercent';
  multiDay: boolean;
}) {
  return (
    <figure>
      <figcaption className="mb-1.5 text-xs font-medium text-ink-2">{title}</figcaption>
      <ResponsiveContainer width="100%" height={110}>
        <AreaChart data={points} margin={{ top: 4, right: 8, bottom: 0, left: -20 }}>
          <CartesianGrid vertical={false} stroke="var(--grid)" />
          <XAxis
            dataKey="t"
            {...AXIS}
            axisLine={{ stroke: 'var(--axis)' }}
            minTickGap={multiDay ? 72 : 48}
            tickFormatter={tickFormatter(multiDay)}
          />
          <YAxis {...AXIS} axisLine={false} width={40} domain={[0, 100]} unit="%" />
          <Area
            {...NO_ANIMATION}
            type="monotone"
            dataKey={dataKey}
            // A gap is the truth when a host could not be read; joining across it would draw a
            // straight line through minutes nobody measured.
            connectNulls={false}
            stroke="var(--series-1)"
            strokeWidth={2}
            fill="var(--series-1)"
            fillOpacity={0.16}
          />
        </AreaChart>
      </ResponsiveContainer>
    </figure>
  );
}

function uptimeOf(seconds: number | null): string {
  if (seconds === null) return '—';
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3_600);
  if (days > 0) return `${days}d ${hours}h`;
  return `${hours}h ${Math.floor((seconds % 3_600) / 60)}m`;
}

/** What the charts are covering, for their captions. */
function chartWindow(range: DateRange | null): string {
  return range ? formatRange(range) : 'last 3 hours';
}

function HostSection({
  host,
  hostRole: role,
  thresholds,
  history,
  range,
}: {
  host: HostStatus;
  hostRole: HostRole;
  thresholds: SystemResponse['thresholds'];
  history: HostMetric[];
  range: DateRange | null;
}) {
  const points = history
    .filter((metric) => metric.host === host.host)
    .map((metric) => ({
      t: new Date(metric.at).getTime(),
      cpuPercent: metric.cpuPercent,
      memoryPercent: metric.memoryPercent,
    }));

  const memoryUsed =
    host.memoryTotalBytes !== null && host.memoryAvailableBytes !== null
      ? host.memoryTotalBytes - host.memoryAvailableBytes
      : null;

  return (
    <div className="border-b border-hairline px-4 py-4 last:border-b-0">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex flex-wrap items-center gap-2 text-sm font-semibold text-ink">
          <HostBadge host={host.host} hostRole={role} />
          <RoleTag hostRole={role} />
          {host.hostname && host.hostname !== host.host ? (
            <span className="text-xs font-normal text-ink-muted">{host.hostname}</span>
          ) : null}
        </h3>
        <div className="flex items-center gap-2 text-xs text-ink-muted">
          {host.ok ? (
            <>
              <span>
                {host.cpuCount ?? '?'} core(s) · load {host.load1?.toFixed(2) ?? '—'} · up{' '}
                {uptimeOf(host.uptimeSeconds)}
              </span>
              <Badge tone="good">
                {host.agentVersion ? `agent ${host.agentVersion}` : 'read directly'}
              </Badge>
            </>
          ) : (
            <Badge tone="critical">Unreachable</Badge>
          )}
        </div>
      </div>

      {host.ok ? null : (
        <p className="mb-3 rounded-md bg-critical/8 px-3 py-2 text-xs [overflow-wrap:anywhere] text-critical">
          {host.error ?? 'The last read failed.'}
        </p>
      )}

      <div className="grid gap-4 sm:grid-cols-2">
        <Meter
          icon={Cpu}
          label="CPU"
          percent={host.cpuPercent}
          tone={toneFor(host.cpuPercent, thresholds.cpu)}
          caption={
            host.cpuPercent === null
              ? 'waiting for a second reading'
              : `${host.cpuCount ?? '?'} core(s)`
          }
        />
        <Meter
          icon={MemoryStick}
          label="Memory"
          percent={host.memoryPercent}
          tone={toneFor(host.memoryPercent, thresholds.memory)}
          caption={
            memoryUsed !== null && host.memoryTotalBytes !== null
              ? `${formatBytes(memoryUsed)} of ${formatBytes(host.memoryTotalBytes)} in use`
              : 'no reading'
          }
        />
      </div>

      {host.disks.length > 0 ? (
        <ul className="mt-4 grid gap-4 sm:grid-cols-2">
          {host.disks.map((disk) => (
            <li key={disk.path}>
              <Meter
                icon={HardDrive}
                label={disk.path}
                percent={disk.percent}
                tone={toneFor(disk.percent, thresholds.disk)}
                caption={`${formatBytes(disk.availableBytes)} free of ${formatBytes(
                  disk.usedBytes + disk.availableBytes,
                )}`}
              />
            </li>
          ))}
        </ul>
      ) : host.ok ? (
        <p className="mt-4 text-xs text-ink-muted">
          No filesystems reported. In a container the host&rsquo;s disks need a bind mount — see{' '}
          <code>docker-compose.yml</code> for the api service, or the agent&rsquo;s{' '}
          <code>/host</code> mount.
        </p>
      ) : null}

      {points.length > 1 ? (
        <div className="mt-4 grid grid-cols-[minmax(0,1fr)] gap-4 sm:grid-cols-2">
          <Sparkline
            title={`CPU, ${chartWindow(range)}`}
            points={points}
            dataKey="cpuPercent"
            multiDay={spansDays(range)}
          />
          <Sparkline
            title={`Memory, ${chartWindow(range)}`}
            points={points}
            dataKey="memoryPercent"
            multiDay={spansDays(range)}
          />
        </div>
      ) : null}
    </div>
  );
}

/** `host` comes from the switcher at the top of the page; null shows every host. */
export function ResourcePanel({
  range,
  host: selected,
  roles,
}: {
  range: DateRange | null;
  host: string | null;
  roles: Map<string, HostRole>;
}) {
  // The meters stay live even inside a range: HostStatus is a single upserted row, so there is
  // no reading from the 3rd to show. Only the charts, which are per-poll samples, move.
  const { data, refresh } = usePoll<SystemResponse>('/api/system', 15_000);
  const { data: history } = usePoll<{ items: HostMetric[] }>(
    `/api/system/history${historyQuery(range, `minutes=${HISTORY_MINUTES}`)}`,
    range ? 0 : 60_000,
  );
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  async function pollNow() {
    setBusy(true);
    setFailure(null);
    try {
      await post('/api/system/poll');
      refresh();
    } catch (cause) {
      setFailure(messageOf(cause));
    } finally {
      setBusy(false);
    }
  }

  const all = data?.items ?? [];
  const order = orderHosts(
    all.map((host) => host.host),
    roles,
  );
  const shown = all.some((host) => host.host === selected)
    ? all.filter((host) => host.host === selected)
    : all;
  const hosts = [...shown].sort((a, b) => order.indexOf(a.host) - order.indexOf(b.host));

  return (
    <CollapsibleCard
      title="Host resources"
      subtitle={
        range
          ? `Meters: last read ${formatSince(data?.lastRunAt)} · charts: ${formatRange(range)}`
          : `Last read ${formatSince(data?.lastRunAt)}`
      }
      action={
        <div className="flex items-center gap-2">
          <ActionError message={failure} />
          <Button onClick={pollNow} disabled={busy}>
            <RefreshCw aria-hidden className={busy ? 'size-3.5 animate-spin' : 'size-3.5'} />
            {busy ? 'Reading' : 'Read now'}
          </Button>
        </div>
      }
    >
      {data && hosts.length > 0 ? (
        <div>
          {hosts.map((host) => (
            <HostSection
              key={host.host}
              host={host}
              hostRole={roles.get(host.host) ?? null}
              thresholds={data.thresholds}
              history={history?.items ?? []}
              range={range}
            />
          ))}
        </div>
      ) : (
        <Empty>
          No host is reporting resources yet. CPU, memory and disk come from a watchcat-agent on
          each machine — see <code>docs/security.md</code>.
        </Empty>
      )}
    </CollapsibleCard>
  );
}
