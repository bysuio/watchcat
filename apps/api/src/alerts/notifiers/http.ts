/**
 * POSTs JSON to a webhook, retrying once on network errors and 5xx.
 *
 * Deliberately not a general retry helper: alert delivery should fail fast and loudly rather
 * than queue up, because a stale alert is worse than a missing one.
 */
export async function postJson(
  url: string,
  body: unknown,
  timeoutMs = 8_000,
  headers: Record<string, string> = {},
): Promise<void> {
  let lastError: unknown;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 1_000));

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (response.ok) return;

      const text = await response.text().catch(() => '');
      const error = new Error(`webhook returned ${response.status}: ${text.slice(0, 200)}`);
      if (response.status < 500 && response.status !== 429) throw error;
      lastError = error;
    } catch (error) {
      lastError = error;
      if (error instanceof Error && error.message.startsWith('webhook returned 4')) throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}
