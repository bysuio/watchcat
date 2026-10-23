import type { HostRole } from '@/lib/hosts';
import { cn } from '@/lib/utils';

const FILL: Record<NonNullable<HostRole> | 'none', string> = {
  primary: 'bg-host-primary text-white',
  standby: 'bg-host-standby text-white',
  none: 'bg-ink/10 text-ink-2',
};

/**
 * The host's name on its role's colour. The name is the badge, so the colour only speeds up
 * telling machines apart; it never has to carry that alone.
 */
export function HostBadge({
  host,
  hostRole: role,
  size = 'sm',
  className,
}: {
  host: string;
  hostRole: HostRole;
  size?: 'sm' | 'lg';
  className?: string;
}) {
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center justify-center rounded-md font-bold tracking-wide',
        size === 'lg' ? 'h-8 min-w-11 px-2 text-sm' : 'h-5 min-w-8 px-1.5 text-[0.6875rem]',
        FILL[role ?? 'none'],
        className,
      )}
    >
      {host}
    </span>
  );
}

const ROLE_TEXT: Record<NonNullable<HostRole>, string> = {
  primary: 'border-host-primary/45 text-host-primary',
  standby: 'border-host-standby/45 text-host-standby',
};

export function RoleTag({ hostRole: role }: { hostRole: HostRole }) {
  if (!role) return null;
  return (
    <span
      className={cn(
        'rounded-full border px-2 py-px text-[0.6875rem] font-semibold tracking-wider uppercase',
        ROLE_TEXT[role],
      )}
    >
      {role}
    </span>
  );
}
