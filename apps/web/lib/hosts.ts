import type { FailoverStatus } from './api';

/** A host's part in failover. `null`: it takes part in none. */
export type HostRole = 'primary' | 'standby' | null;

/**
 * Roles read off the failover targets: a target's `host` is primary, its `drHost` standby.
 * There is no separate setting for this — a host is "the DR server" because records fail over
 * to it, and naming it so anywhere else would be a second place to keep in step.
 */
export function hostRoles(failover: FailoverStatus | null): Map<string, HostRole> {
  const roles = new Map<string, HostRole>();
  for (const target of failover?.targets ?? []) {
    roles.set(target.host, 'primary');
    if (target.drHost && roles.get(target.drHost) !== 'primary') {
      roles.set(target.drHost, 'standby');
    }
  }
  return roles;
}

const ROLE_ORDER: Record<string, number> = { primary: 0, standby: 1 };

/** Primary first, then standby, then everything else by name. */
export function orderHosts(hosts: Iterable<string>, roles: Map<string, HostRole>): string[] {
  return [...new Set(hosts)].sort(
    (a, b) =>
      (ROLE_ORDER[roles.get(a) ?? ''] ?? 2) - (ROLE_ORDER[roles.get(b) ?? ''] ?? 2) ||
      a.localeCompare(b),
  );
}

/**
 * The records a container on `host` serves or stands by for, so a container's card can say
 * that it is the one failover watches.
 */
export function recordsFor(failover: FailoverStatus | null, host: string, name: string): string[] {
  return (failover?.targets ?? [])
    .filter(
      (target) =>
        (target.host === host && target.containers.includes(name)) ||
        (target.drHost === host && target.drContainers.includes(name)),
    )
    .map((target) => target.record);
}
