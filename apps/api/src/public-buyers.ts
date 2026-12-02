/**
 * `/api/v1/public/buyers/*`: keyless, for the landing page and the pixel.
 *
 *   POST /preview   a website in, the public conversations its buyers are
 *                   having out. Model calls and archive reads, so it is
 *                   throttled per address and overall, and an answer is kept
 *                   for a day per site so a refresh costs nothing.
 *   GET  /recent    the strongest posts monitors found lately: where, title,
 *                   link and fit. Never the product, workspace or author.
 *   GET  /px.js     the attribution pixel a product puts on its own site.
 *   POST /px        one pixel event (visit, signup, purchase) against the
 *                   lead its ref names. Always 204, so the pixel never shows
 *                   an error on someone else's site.
 */

import { Hono, type Context } from 'hono';
import type { TextModel } from '@outreachgraph/ai';
import type { Client } from '@outreachgraph/db';
import {
  normalizeSiteUrl,
  pixelScript,
  previewBuyerConversations,
  recentPublicConversations,
  recordLeadConversion,
  PreviewInputError,
  type BuyerPreview,
  type BuyerPreviewDeps,
} from '@outreachgraph/pipeline';
import { ApiError, type AppEnv } from './context';
import { clientKey, FixedWindowLimiter } from './public-directory';

const HOUR_MS = 3_600_000;
const PREVIEW_CACHE_MS = 24 * HOUR_MS;

export interface PublicBuyerDeps {
  readonly db: Client;
  readonly model?: TextModel | undefined;
  /** Where the pixel posts back to: the public origin of this API. */
  readonly origin: (request: Request) => string;
  /** Test seams. */
  readonly preview?: ((url: string) => Promise<BuyerPreview>) | undefined;
  readonly previewDeps?: Partial<BuyerPreviewDeps> | undefined;
  readonly perAddressLimiter?: FixedWindowLimiter | undefined;
  readonly globalLimiter?: FixedWindowLimiter | undefined;
}

function hostKey(url: string): string {
  return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
}

export function publicBuyerRoutes(deps: PublicBuyerDeps): Hono<AppEnv> {
  const router = new Hono<AppEnv>();
  const perAddress = deps.perAddressLimiter ?? new FixedWindowLimiter(5, HOUR_MS);
  // Every preview is a handful of model calls; this is the ceiling on what
  // strangers can spend in an hour, whatever addresses they come from.
  const overall = deps.globalLimiter ?? new FixedWindowLimiter(60, HOUR_MS);
  const pixelLimiter = new FixedWindowLimiter(240, 60_000);
  const cache = new Map<string, { at: number; preview: BuyerPreview }>();
  const inflight = new Map<string, Promise<void>>();

  const failures = new Map<string, { at: number; error: unknown }>();

  /** Starts a preview in the background; the result lands in the cache. */
  const start = (key: string, url: string): void => {
    failures.delete(key);
    const job = run(url)
      .then((preview) => {
        cache.set(key, { at: Date.now(), preview });
        if (cache.size > 2_000) {
          const oldest = [...cache.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, 500);
          for (const [k] of oldest) cache.delete(k);
        }
      })
      .catch((error: unknown) => {
        failures.set(key, { at: Date.now(), error });
        if (!(error instanceof PreviewInputError))
          console.log(`buyer preview ${key}: ${String(error)}`);
      })
      .finally(() => {
        inflight.delete(key);
      });
    inflight.set(key, job);
  };

  /** The finished preview for a key, its error, or a 404. */
  const answer = (c: Context<AppEnv>, key: string) => {
    const cached = cache.get(key);
    if (cached) return c.json({ status: 'done', preview: cached.preview, cached: false });
    const failed = failures.get(key);
    if (failed) {
      if (failed.error instanceof PreviewInputError)
        throw ApiError.badRequest(failed.error.message);
      throw new ApiError(502, 'preview_failed', 'the preview could not finish; try again');
    }
    throw ApiError.notFound('preview');
  };

  const run =
    deps.preview ??
    ((url: string) =>
      previewBuyerConversations({ model: deps.model, ...(deps.previewDeps ?? {}) }, url));

  router.post('/preview', async (c) => {
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      throw ApiError.badRequest('send JSON: {"url": "example.com"}');
    }
    const input =
      typeof (raw as { url?: unknown })?.url === 'string' ? (raw as { url: string }).url : '';
    let url: string;
    try {
      url = normalizeSiteUrl(input.slice(0, 300));
    } catch (error) {
      throw ApiError.badRequest((error as Error).message);
    }
    const key = hostKey(url);

    const cached = cache.get(key);
    if (cached && Date.now() - cached.at < PREVIEW_CACHE_MS) {
      return c.json({ status: 'done', preview: cached.preview, cached: true });
    }

    const pending = inflight.get(key);
    if (!pending) {
      for (const limiter of [perAddress.take(clientKey(c.req.raw)), overall.take('all')]) {
        if (!limiter.allowed) {
          throw new ApiError(
            429,
            'rate_limited',
            'too many previews right now; try again later, or sign up to run it on a schedule',
            { retryAfterSeconds: limiter.retryAfterSeconds },
          );
        }
      }
    }

    if (!pending) start(key, url);

    // Wait a little: a fast answer comes back in this response. A slow one
    // (c0mpute under load can take minutes) is a 202 the client polls.
    const waitMs = Math.min(Math.max(Number(c.req.query('wait') ?? 20) || 0, 0), 60) * 1000;
    const done = await Promise.race([
      inflight.get(key)?.then(
        () => true,
        () => true,
      ) ?? Promise.resolve(true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), waitMs)),
    ]);
    if (!done) return c.json({ status: 'running', id: key }, 202);
    return answer(c, key);
  });

  /** Poll a preview started by POST /preview. */
  router.get('/preview/:id', (c) => {
    const key = c.req.param('id').toLowerCase().slice(0, 253);
    if (inflight.has(key)) return c.json({ status: 'running', id: key }, 202);
    return answer(c, key);
  });

  router.get('/recent', async (c) => {
    const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 6) || 6, 1), 12);
    c.header('cache-control', 'public, max-age=600');
    return c.json({ conversations: await recentPublicConversations(deps.db, { limit }) });
  });

  router.get('/px.js', (c) => {
    c.header('content-type', 'application/javascript; charset=utf-8');
    c.header('cache-control', 'public, max-age=3600');
    c.header('access-control-allow-origin', '*');
    return c.body(pixelScript(deps.origin(c.req.raw)));
  });

  router.options('/px', (c) => {
    c.header('access-control-allow-origin', '*');
    c.header('access-control-allow-methods', 'POST, GET, OPTIONS');
    c.header('access-control-allow-headers', 'content-type');
    return c.body(null, 204);
  });

  const pixel = async (
    request: Request,
    fields: { ref?: unknown; event?: unknown; visitor?: unknown; value?: unknown },
  ): Promise<void> => {
    if (!pixelLimiter.take(clientKey(request)).allowed) return;
    if (typeof fields.ref !== 'string' || typeof fields.event !== 'string') return;
    const value = Number(fields.value);
    await recordLeadConversion(deps.db, {
      ref: fields.ref.slice(0, 80),
      event: fields.event.slice(0, 20),
      visitor: typeof fields.visitor === 'string' ? fields.visitor.slice(0, 120) : '',
      ...(fields.value !== undefined && Number.isFinite(value) ? { value } : {}),
    }).catch((error: Error) => {
      console.log(`pixel: ${error.message}`);
    });
  };

  // sendBeacon posts text/plain so no preflight is needed; read it as text.
  router.post('/px', async (c) => {
    let fields: Record<string, unknown> = {};
    try {
      const text = await c.req.text();
      fields = text ? (JSON.parse(text.slice(0, 2_000)) as Record<string, unknown>) : {};
    } catch {
      fields = {};
    }
    await pixel(c.req.raw, fields);
    c.header('access-control-allow-origin', '*');
    return c.body(null, 204);
  });

  // For sites that cannot run a script: an <img> with the same fields.
  router.get('/px', async (c) => {
    await pixel(c.req.raw, {
      ref: c.req.query('ref'),
      event: c.req.query('event') ?? 'visit',
      visitor: c.req.query('visitor'),
      value: c.req.query('value'),
    });
    c.header('access-control-allow-origin', '*');
    c.header('cache-control', 'no-store');
    return c.body(null, 204);
  });

  return router;
}
