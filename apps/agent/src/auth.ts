import { createHash, timingSafeEqual } from 'node:crypto';

export type AuthResult = { ok: true } | { ok: false; status: number; error: string };

/**
 * Compares two secrets without leaking how much of the prefix matched.
 *
 * Both sides are hashed first so the buffers are always 32 bytes: `timingSafeEqual` throws on a
 * length mismatch, and branching on that would tell an attacker the token's length before they
 * ever guess a character.
 */
function secretsMatch(a: string, b: string): boolean {
  const digestA = createHash('sha256').update(a).digest();
  const digestB = createHash('sha256').update(b).digest();
  return timingSafeEqual(digestA, digestB);
}

/** Extracts the bearer token from an Authorization header, or null when there is not one. */
export function bearerToken(header: string | undefined): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? (match[1] as string).trim() : null;
}

export function authorize(expected: string | null, header: string | undefined): AuthResult {
  if (expected === null) return { ok: true };

  const presented = bearerToken(header);
  if (presented === null) {
    return { ok: false, status: 401, error: 'Authorization: Bearer <token> is required.' };
  }
  if (!secretsMatch(expected, presented)) {
    return { ok: false, status: 403, error: 'Token rejected.' };
  }
  return { ok: true };
}
