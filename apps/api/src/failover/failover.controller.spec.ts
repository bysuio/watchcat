import { describe, expect, it, vi } from 'vitest';
import { FailoverController } from './failover.controller.js';
import type { FailoverService } from './failover.service.js';

describe('FailoverController', () => {
  it('moves the record named in the path and hands back what the service said', async () => {
    const switchToDr = vi.fn(async (record: string) => `switched ${record}`);
    const failBack = vi.fn(async (record: string) => `${record} stays on DR`);
    const api = new FailoverController({ switchToDr, failBack } as unknown as FailoverService);

    expect(await api.switchToDr('blog.example.net')).toEqual({
      message: 'switched blog.example.net',
    });
    expect(switchToDr).toHaveBeenCalledWith('blog.example.net', 'switched from the dashboard');
    expect(await api.failBack('blog.example.net')).toEqual({
      message: 'blog.example.net stays on DR',
    });
  });
});
