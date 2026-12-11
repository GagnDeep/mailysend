import { queueRole } from '@mailysend/core'
import { createStartHandler, defaultStreamHandler } from '@tanstack/react-start/server'
import { PRERENDER_HEADER, PRERENDER_PAGES } from './content/site-map.ts'
import { DEMO_COOKIE } from './server/api/demo.ts'
import { api } from './server/api/index.ts'
import { actorFromSession } from './server/auth.ts'
import { configure, isClaimed } from './server/bootstrap.ts'
import { consumeBroadcastPages } from './server/consumers/broadcast.ts'
import { consumeEventQueue } from './server/consumers/events.ts'
import { consumeInbound } from './server/consumers/inbound.ts'
import { consumeWebhooks } from './server/consumers/webhooks.ts'
import { tenancyFor } from './server/context.ts'
import { runCron } from './server/cron.ts'
import { type Env, runWithEnv } from './server/env.ts'
import { handleInboundEmail } from './server/inbound-handler.ts'
import { consumeSend } from './server/send/consumer.ts'
import { handleClick, handleOpen, handleUnsubscribe } from './server/tracking.ts'
import { VERSION } from './version.ts'

/**
 * The single server entry.
 *
 * One Worker serves the marketing site, the dashboard, the REST API, the MCP
 * endpoint and the tracking routes, because the one-click deploy has to
 * provision one thing. The split into `apps/track` exists for the hosted
 * product's cold-start budget, not because the code needs to be apart.
 *
 * Routing order is deliberate: the cheap, high-volume paths (tracking) are
 * matched before anything that could touch a database, and the API is matched
 * before the React handler so a `/v1` request never pays for SSR.
 */

const startHandler = createStartHandler(defaultStreamHandler)
declare const __MS_PRERENDER_TOKEN__: string
const prerenderPaths = new Set(PRERENDER_PAGES.map(({ path }) => path))

function isPrerenderRequest(request: Request): boolean {
  if (
    typeof __MS_PRERENDER_TOKEN__ === 'undefined' ||
    !__MS_PRERENDER_TOKEN__ ||
    request.method !== 'GET' ||
    request.headers.get(PRERENDER_HEADER) !== __MS_PRERENDER_TOKEN__
  ) {
    return false
  }
  const path = new URL(request.url).pathname.replace(/\/$/, '') || '/'
  return prerenderPaths.has(path)
}

/**
 * What to answer when the instance cannot finish booting.
 *
 * `configure()` runs before routing, so anything it throws used to be a bare
 * 500 on every path there is. That is the worst possible shape for the failure
 * it actually produces: a deployment whose migrations did not complete answered
 * `/v1/health` with a 500 and no body, so neither the operator nor a monitor
 * could tell a broken database from a broken Worker, and the one page that
 * exists to say what is wrong said nothing.
 *
 * So the reason travels. `/v1/health` keeps its contract — the same JSON shape
 * a healthy instance returns, with `database` carrying the error and a 503 that
 * a load balancer already knows how to read — and every other path gets plain
 * text an operator can act on. 503 with `retry-after`, not 500, because the
 * usual cause is transient and the next boot genuinely may succeed.
 */
function bootFailure(request: Request, err: unknown): Response {
  const detail = err instanceof Error ? err.message : String(err)
  console.error('[boot] the instance could not be configured', err)
  const headers = { 'cache-control': 'no-store', 'retry-after': '5' }

  if (new URL(request.url).pathname === '/v1/health') {
    return Response.json(
      {
        status: 'degraded',
        mode: 'unknown',
        version: VERSION,
        database: detail,
        time: new Date().toISOString(),
      },
      { status: 503, headers },
    )
  }

  return new Response(
    `This MailySend instance could not finish starting up.\n\n${detail}\n\n` +
      'Nothing was served because the database is not ready. The logs for this\n' +
      'deployment carry the same error with a stack trace, and /v1/health returns\n' +
      'it as JSON.\n',
    { status: 503, headers: { ...headers, 'content-type': 'text/plain; charset=utf-8' } },
  )
}

const redirect = (location: string): Response =>
  new Response(null, { status: 302, headers: { location, 'cache-control': 'no-store' } })

async function route(request: Request, env: Env, _ctx: ExecutionContextLike): Promise<Response> {
  const url = new URL(request.url)
  const { pathname } = url

  // --- tracking ------------------------------------------------------------
  if (pathname.startsWith('/o/')) return handleOpen(request, env, pathname.slice(3))
  if (pathname.startsWith('/c/')) return handleClick(request, env, pathname.slice(3))
  if (pathname.startsWith('/u/')) return handleUnsubscribe(request, env, pathname.slice(3))

  // --- api -----------------------------------------------------------------
  // The live socket is matched before the router: an upgrade is not a response
  // Hono can produce, and the 101 has to come back from the actor that keeps
  // the socket.
  if (pathname === '/v1/live') {
    const { handleLiveSocket } = await import('./server/live.ts')
    return handleLiveSocket(request, env)
  }
  if (pathname === '/v1' || pathname.startsWith('/v1/')) return api.fetch(request, env)

  // --- first run, and the dashboard guard ----------------------------------
  //
  // Both of these were client-side and therefore too late. `/app` is `ssr:
  // true`, so the entire dashboard shell — sidebar, topbar, workspace name —
  // streamed to anonymous visitors and only bounced them after hydration; a
  // reader with JavaScript off never bounced at all. And a self-hosted instance
  // served the marketing site at its own root, which is somebody else's shop
  // window sitting where the operator expected their dashboard.
  if (pathname === '/app' || pathname.startsWith('/app/')) {
    const sql = tenancyFor(env).db('')
    if (!(await isClaimed(sql))) return redirect('/setup')
    if (!(await actorFromSession(request, sql))) {
      // The demo tour is the one way past this without a session, and only on
      // a shop window. It is not an authentication bypass: the shell rendered
      // here holds no data, every screen inside it is served from fixtures in
      // the browser bundle, and a `/v1` request carrying this cookie and no
      // session is still anonymous and still gets a 401.
      const touring =
        env.MS_LANDING === 'marketing' &&
        (request.headers.get('cookie') ?? '').includes(`${DEMO_COOKIE}=1`)
      if (!touring) {
        return redirect(`/sign-in?next=${encodeURIComponent(pathname + url.search)}`)
      }
    }
  }

  if (pathname === '/' && env.MS_LANDING === 'app') {
    // The marketing pages stay reachable by URL — `/docs` is the reason anybody
    // self-hosts this in the first place — but they are not what the root of
    // your own instance should be.
    return redirect((await isClaimed(tenancyFor(env).db(''))) ? '/app' : '/setup')
  }

  // Sign-out is a plain form POST rather than a `fetch` to `/v1`, because the
  // moment somebody most wants out is the moment the client bundle has broken.
  // It answers with a redirect so a browser lands somewhere, and clears the
  // cookie even if the session row is already gone.
  if (pathname === '/auth/sign-out' && request.method === 'POST') {
    const response = await api.fetch(
      new Request(`${url.origin}/v1/auth/session`, {
        method: 'DELETE',
        headers: request.headers,
      }),
      env,
    )
    return new Response(null, {
      status: 303,
      headers: {
        location: '/sign-in',
        ...(response.headers.get('set-cookie')
          ? { 'set-cookie': response.headers.get('set-cookie') as string }
          : {}),
      },
    })
  }

  if (pathname === '/mcp' || pathname.startsWith('/mcp/')) {
    const { handleMcp } = await import('./server/mcp.ts')
    return handleMcp(request)
  }

  // The API reference reads the same OpenAPI document the SDKs generate from,
  // so a drifted endpoint is visible on the docs page rather than only in a
  // failing SDK build.
  if (pathname === '/reference') {
    const { Scalar } = await import('@scalar/hono-api-reference')
    return Scalar({ url: '/v1/openapi.json', pageTitle: 'MailySend API' })(
      { req: { raw: request } } as never,
      async () => {},
    ) as unknown as Response
  }

  return startHandler(request)
}

/**
 * On Workers the runtime hands us `env` and `ctx`. On Node it hands us neither,
 * so the first request builds them — one seam, resolved here, instead of a
 * runtime check in every handler.
 */
async function resolve(
  env: Env | undefined,
  ctx: ExecutionContextLike | undefined,
): Promise<{ env: Env; ctx: ExecutionContextLike }> {
  if (env?.DB) return { env, ctx: ctx ?? passthroughCtx }
  const runtime = await import('./server/node-runtime.ts')
  return { env: await runtime.startNodeRuntime(), ctx: runtime.nodeCtx }
}

const passthroughCtx: ExecutionContextLike = {
  waitUntil(promise) {
    promise.catch((err) => console.error('[background]', err))
  },
}

export default {
  async fetch(
    request: Request,
    maybeEnv?: Env,
    maybeCtx?: ExecutionContextLike,
  ): Promise<Response> {
    // The build renders public HTML without booting storage, queues, or cron.
    // The token and page list keep this path separate from runtime routing.
    if (isPrerenderRequest(request)) return startHandler(request)

    const resolved = await resolve(maybeEnv, maybeCtx)
    // Migrations, the first workspace, and any value the deployment did not
    // configure — resolved here so a one-click deploy with no variables set
    // still answers its first request with a working instance.
    let env: Env
    try {
      env = await configure(resolved.env, request)
    } catch (err) {
      return bootFailure(request, err)
    }
    const ctx = resolved.ctx
    // Request-scoped, not module-scoped: a module-level variable would leak one
    // request's workspace into another under concurrency, which on Workers is
    // the default rather than the exception.
    return runWithEnv(env, ctx, () => route(request, env, ctx))
  },

  async queue(batch: QueueBatchLike, rawEnv: Env, ctx: ExecutionContextLike): Promise<void> {
    const env = await configure(rawEnv)
    return runWithEnv(env, ctx, async () => {
      // By role, not by name: a second instance on the same account consumes
      // `mailysend16-send` rather than `ms-send`, because a queue has exactly
      // one consumer account-wide. See `queueRole`.
      switch (queueRole(batch.queue)) {
        case 'send':
        case 'send-bulk':
          return consumeSend(batch as never, env)
        case 'events-cf':
        case 'events-raw':
        case 'events-norm':
          return consumeEventQueue(batch as never, env)
        case 'webhooks':
          return consumeWebhooks(batch as never, env)
        case 'broadcast-pages':
          return consumeBroadcastPages(batch as never, env)
        case 'inbound':
          return consumeInbound(batch as never, env)
        default: {
          const { consumeMisc } = await import('./server/consumers/misc.ts')
          return consumeMisc(batch as never, env)
        }
      }
    })
  },

  /** Cloudflare's inbound mail handler. Deliberately does almost nothing. */
  async email(message: EmailMessageLike, rawEnv: Env, ctx: ExecutionContextLike): Promise<void> {
    const env = await configure(rawEnv)
    return runWithEnv(env, ctx, () => handleInboundEmail(message, env))
  },

  async scheduled(event: { cron: string }, rawEnv: Env, ctx: ExecutionContextLike): Promise<void> {
    const env = await configure(rawEnv)
    return runWithEnv(env, ctx, () => runCron(event.cron, env))
  },
}

/**
 * Re-exported so `wrangler.jsonc` can bind them by class name.
 *
 * These used to be the actor classes themselves, which Workers accepts as
 * Durable Objects and then refuses to call: RPC requires `extends
 * DurableObject`, and says so only when a method is invoked. See
 * `server/durable-objects.ts`.
 */
export {
  AutomationCohortDO,
  AutomationRunDO,
  BroadcastCounterDO,
  BroadcastDO,
  MailboxDO,
  ScheduleShardDO,
  SegmentDO,
  SendingDomainDO,
  WebhookEndpointDO,
  WorkspaceHubDO,
} from './server/durable-objects.ts'

interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void
  passThroughOnException?(): void
}
interface QueueBatchLike {
  queue: string
  messages: unknown[]
}
interface EmailMessageLike {
  from: string
  to: string
  raw: ReadableStream
  rawSize: number
  headers: Headers
  setReject(reason: string): void
}
