export class WebhookError extends Error {
  constructor(
    readonly status: number,
    text: string,
  ) {
    super(`webhook returned ${status}: ${text.slice(0, 200)}`);
  }
}

/**
 * Sends JSON to a webhook, retrying once on network errors and 5xx.
 *
 * Deliberately not a general retry helper: alert delivery should fail fast and loudly rather
 * than queue up, because a stale alert is worse than a missing one.
 */
export async function sendJson(
  method: 'POST' | 'GET' | 'DELETE',
  url: string,
  body: unknown,
  timeoutMs = 8_000,
  headers: Record<string, string> = {},
): Promise<Response> {
  let lastError: unknown;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 1_000));

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, {
        method,
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (response.ok) return response;

      const text = await response.text().catch(() => '');
      throw new WebhookError(response.status, text);
    } catch (error) {
      if (error instanceof WebhookError && error.status < 500) throw error;
      lastError = error;
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

export function postJson(
  url: string,
  body: unknown,
  timeoutMs?: number,
  headers?: Record<string, string>,
): Promise<Response> {
  return sendJson('POST', url, body, timeoutMs, headers);
}
