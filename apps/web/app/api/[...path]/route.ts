import type { NextRequest } from 'next/server';

/**
 * Proxies the dashboard's `/api/*` calls to the watchcat API.
 *
 * This is a route handler rather than a `rewrites()` entry because `output: standalone` freezes
 * rewrite destinations into the build, which would bake the API URL into the image and make
 * `WATCHCAT_API_URL` do nothing at runtime. Reading the variable per request keeps one published
 * port, no CORS, and no rebuild to point at a different API.
 */
export const dynamic = 'force-dynamic';

function apiBase(): string {
  return process.env.WATCHCAT_API_URL ?? 'http://localhost:4000';
}

/**
 * Whether a state-changing request came from the dashboard itself.
 *
 * The API has no login of its own, so whatever stands in front of it — loopback, an SSH tunnel,
 * nginx basic auth — is all that guards "Switch to DR". A browser sends that guard's credentials
 * with a cross-site form POST too, so any page an operator opens could otherwise move DNS.
 * Modern browsers say where a request came from in `Sec-Fetch-Site`; older ones only send
 * `Origin`, which is compared with the host the browser addressed. A request with neither is not
 * from a browser and so cannot be forged by a page.
 */
function fromDashboard(request: NextRequest): boolean {
  const site = request.headers.get('sec-fetch-site');
  if (site !== null) return site === 'same-origin';

  const origin = request.headers.get('origin');
  if (origin === null) return true;
  try {
    return new URL(origin).host === request.headers.get('host');
  } catch {
    return false;
  }
}

async function proxy(request: NextRequest, path: string[]): Promise<Response> {
  if (request.method !== 'GET' && !fromDashboard(request)) {
    return Response.json(
      { error: 'Cross-site requests cannot change watchcat. Use the dashboard.' },
      { status: 403 },
    );
  }

  const base = apiBase();
  const target = new URL(`/api/${path.join('/')}`, base);
  target.search = request.nextUrl.search;

  const headers: Record<string, string> = { accept: 'application/json' };
  const contentType = request.headers.get('content-type');
  let body: ArrayBuffer | undefined;
  if (request.method !== 'GET') {
    body = await request.arrayBuffer();
    if (body.byteLength === 0) body = undefined;
    else if (contentType) headers['content-type'] = contentType;
  }

  try {
    const upstream = await fetch(target, {
      method: request.method,
      headers,
      body,
      cache: 'no-store',
    });

    return new Response(upstream.body, {
      status: upstream.status,
      headers: {
        'content-type': upstream.headers.get('content-type') ?? 'application/json',
        'cache-control': 'no-store',
      },
    });
  } catch (cause) {
    // The address and the reason go to the server log; the browser learns only that it failed.
    console.error(`watchcat api unreachable at ${base}:`, cause);
    return Response.json({ error: 'watchcat api unreachable' }, { status: 502 });
  }
}

type Context = { params: Promise<{ path: string[] }> };

export async function GET(request: NextRequest, context: Context): Promise<Response> {
  return proxy(request, (await context.params).path);
}

export async function POST(request: NextRequest, context: Context): Promise<Response> {
  return proxy(request, (await context.params).path);
}

export async function DELETE(request: NextRequest, context: Context): Promise<Response> {
  return proxy(request, (await context.params).path);
}
