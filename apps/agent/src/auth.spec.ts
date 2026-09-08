import { describe, expect, it } from 'vitest';
import { authorize, bearerToken } from './auth.js';

const TOKEN = 'a'.repeat(32);

describe('bearerToken', () => {
  it('reads the token out of the header', () => {
    expect(bearerToken(`Bearer ${TOKEN}`)).toBe(TOKEN);
  });

  it('accepts the scheme in any case, as RFC 7235 requires', () => {
    expect(bearerToken(`bearer ${TOKEN}`)).toBe(TOKEN);
  });

  it('returns null for a missing or unusable header', () => {
    expect(bearerToken(undefined)).toBeNull();
    expect(bearerToken('')).toBeNull();
    expect(bearerToken(TOKEN)).toBeNull();
    expect(bearerToken('Basic dXNlcjpwYXNz')).toBeNull();
  });
});

describe('authorize', () => {
  it('accepts the right token', () => {
    expect(authorize(TOKEN, `Bearer ${TOKEN}`)).toEqual({ ok: true });
  });

  it('answers 401 when nothing was presented and 403 when it was wrong', () => {
    expect(authorize(TOKEN, undefined)).toMatchObject({ ok: false, status: 401 });
    expect(authorize(TOKEN, `Bearer ${'b'.repeat(32)}`)).toMatchObject({ ok: false, status: 403 });
  });

  it('rejects a token of a different length rather than throwing', () => {
    // timingSafeEqual throws on unequal buffers; hashing first is what makes this a plain 403.
    expect(authorize(TOKEN, 'Bearer short')).toMatchObject({ ok: false, status: 403 });
  });

  it('lets everything through when auth was explicitly waived', () => {
    expect(authorize(null, undefined)).toEqual({ ok: true });
  });
});
