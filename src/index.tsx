import { Hono, type MiddlewareHandler } from 'hono'
import { basicAuth } from 'hono/basic-auth'
import { bearerAuth } from 'hono/bearer-auth'
import { timingSafeEqual } from 'hono/utils/buffer'
import { parseEvent } from './events'
import { SessionsPage } from './page'
import { renderer } from './renderer'
import { applyEvent, deleteStale, listSessions } from './sessions'
import { deleteOldUsage, recordSender, recordView, usage } from './usage'

export type Bindings = {
  DB: D1Database
  /** Shared token the hooks send as `Authorization: Bearer …`. A Worker secret. */
  INGEST_TOKEN: string
  /** Shared password of the page and GET /api/sessions (Basic auth; any user name). A Worker secret. */
  VIEW_PASSWORD: string
  /** Only repos of this GitHub owner are accepted. Defaults to teamony-labs. */
  AI_DASHBOARD_ORG?: string
}

const DEFAULT_ORG = 'teamony-labs'

type AppEnv = { Bindings: Bindings }

const app = new Hono<AppEnv>()

// Decision 12: the viewers share one password. The user name is not checked.
const viewAuth: MiddlewareHandler<AppEnv>[] = [
  async (c, next) => {
    // Fail closed when the secret is not set.
    if (!c.env.VIEW_PASSWORD) return c.text('VIEW_PASSWORD is not set', 500)
    await next()
  },
  basicAuth({
    realm: 'ai-dashboard',
    verifyUser: (_user, given, c) => timingSafeEqual((c.env as Bindings).VIEW_PASSWORD, given),
  }),
]

app.get('/', ...viewAuth, renderer, async (c) => {
  const now = Date.now()
  // The 30-second reload is not a person opening the page (decision 14).
  if (c.req.query('auto') !== '1') await recordView(c.env.DB, now)
  const [sessions, counts] = await Promise.all([listSessions(c.env.DB, now), usage(c.env.DB, now)])
  return c.render(<SessionsPage sessions={sessions} usage={counts} now={now} />)
})

app.post(
  '/api/events',
  async (c, next) => {
    // Fail closed when the secret is not set.
    if (!c.env.INGEST_TOKEN) return c.json({ error: 'INGEST_TOKEN is not set' }, 500)
    return bearerAuth<AppEnv>({ token: c.env.INGEST_TOKEN })(c, next)
  },
  async (c) => {
    let body: unknown
    try {
      body = await c.req.json()
    } catch {
      return c.json({ error: 'body must be JSON' }, 400)
    }
    const parsed = parseEvent(body, c.env.AI_DASHBOARD_ORG || DEFAULT_ORG)
    if (!parsed.ok) return c.json({ error: parsed.error }, 400)
    const now = Date.now()
    const result = await applyEvent(c.env.DB, parsed.event, now)
    if (result === 'too_old') return c.json({ error: 'at is 12 hours old or older' }, 422)
    if (parsed.event.person_email) await recordSender(c.env.DB, parsed.event.person_email, now)
    return c.json({ ok: true })
  },
)

app.get('/api/sessions', ...viewAuth, async (c) => {
  return c.json({ sessions: await listSessions(c.env.DB, Date.now()) })
})

export default {
  fetch: app.fetch,
  async scheduled(_controller: ScheduledController, env: Bindings) {
    const now = Date.now()
    await deleteStale(env.DB, now)
    await deleteOldUsage(env.DB, now)
  },
} satisfies ExportedHandler<Bindings>
