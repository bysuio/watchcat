'use client';

import type { LucideIcon } from 'lucide-react';
import { Activity, BellRing, Boxes, HardDrive, ShieldCheck } from 'lucide-react';
import type { ReactNode } from 'react';
import type { Overview } from '@/lib/api';
import { formatBytes, formatNumber } from '@/lib/utils';
import type { Tone } from './ui/badge';

const TONE_TEXT: Record<Tone, string> = {
  good: 'text-good',
  warning: 'text-warning',
  serious: 'text-serious',
  critical: 'text-critical',
  neutral: 'text-ink',
};

/**
 * A headline number is a stat tile, not a chart. The tone colours the number *and* the caption
 * words beside it, so the state never rests on colour alone.
 */
function Tile({
  icon: Icon,
  label,
  value,
  caption,
  tone = 'neutral',
}: {
  icon: LucideIcon;
  label: string;
  value: ReactNode;
  caption: string;
  tone?: Tone;
}) {
  return (
    <div className="rounded-xl border border-hairline bg-surface p-4">
      <div className="flex items-center gap-2 text-xs font-medium text-ink-muted">
        <Icon aria-hidden className="size-3.5" />
        {label}
      </div>
      <p className={`mt-2 text-3xl leading-none font-semibold ${TONE_TEXT[tone]}`}>{value}</p>
      <p className="mt-1.5 text-xs text-ink-2">{caption}</p>
    </div>
  );
}

export function StatTiles({ overview }: { overview: Overview | null }) {
  const ssl = overview?.ssl;
  const containers = overview?.containers;
  const system = overview?.system;
  const traffic = overview?.traffic;
  const alerts = overview?.alerts;

  const sslTone: Tone = !ssl
    ? 'neutral'
    : ssl.failing > 0
      ? 'critical'
      : ssl.expiringSoon > 0
        ? 'warning'
        : 'good';

  const containerTone: Tone = !containers
    ? 'neutral'
    : containers.failing > 0
      ? 'critical'
      : containers.total === 0
        ? 'neutral'
        : 'good';

  // The fullest filesystem across every host, because a fleet's disk health is its worst disk.
  const disk = system?.fullestDisk ?? null;
  const diskTone: Tone = !system?.enabled
    ? 'neutral'
    : system.failing > 0
      ? 'critical'
      : disk === null
        ? 'neutral'
        : disk.percent >= 90
          ? 'critical'
          : disk.percent >= 80
            ? 'warning'
            : 'good';

  const alertTone: Tone = !alerts
    ? 'neutral'
    : alerts.critical > 0
      ? 'critical'
      : alerts.warning > 0
        ? 'warning'
        : 'good';

  return (
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
      <Tile
        icon={ShieldCheck}
        label="Certificates"
        value={ssl ? ssl.total : '—'}
        tone={sslTone}
        caption={
          !ssl || ssl.total === 0
            ? 'None configured'
            : ssl.failing > 0
              ? `${ssl.failing} expired, untrusted or unreachable`
              : ssl.expiringSoon > 0
                ? `${ssl.expiringSoon} expiring soon`
                : ssl.soonest?.daysLeft != null
                  ? `Soonest: ${ssl.soonest.host} in ${ssl.soonest.daysLeft}d`
                  : 'All valid'
        }
      />
      <Tile
        icon={Boxes}
        label="Containers"
        value={containers ? `${containers.ok}/${containers.total}` : '—'}
        tone={containerTone}
        caption={
          !containers || containers.total === 0
            ? 'None matched'
            : containers.failing > 0
              ? `${containers.failing} unhealthy or stopped`
              : 'All healthy'
        }
      />
      <Tile
        icon={HardDrive}
        label="Disk"
        value={disk ? `${disk.percent.toFixed(0)}%` : '—'}
        tone={diskTone}
        caption={
          !system?.enabled
            ? 'Resource monitoring off'
            : system.failing > 0
              ? `${system.failing} host(s) unreachable`
              : disk === null
                ? 'No host reporting'
                : `${formatBytes(disk.availableBytes)} free on ${disk.host}:${disk.path}`
        }
      />
      <Tile
        icon={Activity}
        label="Requests (5 min)"
        value={traffic?.enabled ? formatNumber(traffic.requestsLast5m) : '—'}
        tone={traffic?.errorsLast5m ? 'critical' : 'neutral'}
        caption={
          !traffic?.enabled
            ? 'Traffic monitoring off'
            : traffic.errorsLast5m > 0
              ? `${formatNumber(traffic.errorsLast5m)} server errors`
              : `${traffic.targets.length} target(s), no 5xx`
        }
      />
      <Tile
        icon={BellRing}
        label="Active alerts"
        value={alerts ? alerts.active : '—'}
        tone={alertTone}
        caption={
          !alerts
            ? 'Loading'
            : alerts.active === 0
              ? 'Nothing firing'
              : `${alerts.critical} critical · ${alerts.warning} warning`
        }
      />
    </div>
  );
}
