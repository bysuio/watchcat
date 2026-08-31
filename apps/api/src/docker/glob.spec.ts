import { describe, expect, it } from 'vitest';
import { matchesAny } from './glob.js';

describe('matchesAny', () => {
  it('matches whole names, not substrings', () => {
    expect(matchesAny('api', ['api'])).toBe(true);
    expect(matchesAny('api-worker', ['api'])).toBe(false);
  });

  it('expands *', () => {
    expect(matchesAny('anything', ['*'])).toBe(true);
    expect(matchesAny('watchcat-api', ['watchcat-*'])).toBe(true);
    expect(matchesAny('shop-api-1', ['*-api-*'])).toBe(true);
  });

  it('treats regex metacharacters in a pattern as literals', () => {
    expect(matchesAny('a.b', ['a.b'])).toBe(true);
    expect(matchesAny('axb', ['a.b'])).toBe(false);
  });
});
