import type { ContainerStatus } from './api';

export interface HostGroup {
  host: string;
  items: ContainerStatus[];
  /** Containers in this group with `ok === false` (stopped, unhealthy, missing). */
  failing: number;
}

/**
 * Case-insensitive substring match on `host/name` and image, so `web`, `app-a/web`, `app-a`
 * and `nginx:1.27` all find the same container.
 */
export function matchesQuery(container: ContainerStatus, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return (
    `${container.host}/${container.name}`.toLowerCase().includes(needle) ||
    container.image.toLowerCase().includes(needle)
  );
}

/** One group per host, keeping the API's order (host asc, then name asc). */
export function groupByHost(items: ContainerStatus[]): HostGroup[] {
  const groups = new Map<string, HostGroup>();
  for (const item of items) {
    let group = groups.get(item.host);
    if (!group) {
      group = { host: item.host, items: [], failing: 0 };
      groups.set(item.host, group);
    }
    group.items.push(item);
    if (!item.ok) group.failing += 1;
  }
  return [...groups.values()];
}
