import { describe, expect, it } from 'vitest';
import { describeError } from './outage.js';

describe('describeError', () => {
  it('appends the cause that fetch hides behind "fetch failed"', () => {
    const cause = Object.assign(new Error('Connect Timeout Error'), {
      code: 'UND_ERR_CONNECT_TIMEOUT',
    });
    expect(describeError(new TypeError('fetch failed', { cause }))).toBe(
      'TypeError: fetch failed (cause: Error: Connect Timeout Error [UND_ERR_CONNECT_TIMEOUT])',
    );
  });

  it('does not repeat a code the cause message already names', () => {
    const cause = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    expect(describeError(new TypeError('fetch failed', { cause }))).toBe(
      'TypeError: fetch failed (cause: Error: read ECONNRESET)',
    );
  });

  it('leaves an error with no cause as it was', () => {
    expect(describeError(new Error('The operation was aborted due to timeout'))).toBe(
      'Error: The operation was aborted due to timeout',
    );
    expect(describeError('plain')).toBe('plain');
  });
});
