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

async function proxy(request: NextRequest, path: string[]): Promise<Response> {
  const base = apiBase();
  const target = new URL(`/api/${path.join('/')}`, base);
  target.search = request.nextUrl.search;

  try {
    // The API takes no request bodies, so none is forwarded.
    const upstream = await fetch(target, {
      method: request.method,
      headers: { accept: 'application/json' },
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
    return Response.json(
      {
        error: `watchcat api unreachable at ${base}`,
        detail: cause instanceof Error ? cause.message : String(cause),
      },
      { status: 502 },
    );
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
