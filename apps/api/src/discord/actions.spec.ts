import { describe, expect, it } from 'vitest';
import { decodeAction, encodeAction } from './actions.js';

describe('alert button ids', () => {
  it('round-trips every action', () => {
    for (const action of [
      { kind: 'mute', alertId: 41, minutes: 480 } as const,
      { kind: 'forget', alertId: 39 } as const,
      { kind: 'switch', alertId: 50 } as const,
      { kind: 'failBack', alertId: 51 } as const,
    ]) {
      expect(decodeAction(encodeAction(action))).toEqual(action);
    }
  });

  it('refuses anything it did not write', () => {
    for (const id of [
      '',
      'mute:41',
      'mute:x:60',
      'forget:',
      'forget:1:2',
      'delete:1',
      'switch:',
      'failback:1',
    ]) {
      expect(decodeAction(id)).toBeNull();
    }
  });
});
