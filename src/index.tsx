import { Hono } from 'hono'
import { bearerAuth } from 'hono/bearer-auth'
import { parseEvent } from './events'
import { renderer } from './renderer'
import { applyEvent, deleteStale, listSessions } from './sessions'

export type Bindings = {
  DB: D1Database
  /** Shared token the hooks send as `Authorization: Bearer …`. A Worker secret. */
  INGEST_TOKEN: string
  /** Only repos of this GitHub owner are accepted. Defaults to teamony-labs. */
  AI_DASHBOARD_ORG?: string
}

const DEFAULT_ORG = 'teamony-labs'

type AppEnv = { Bindings: Bindings }

const app = new Hono<AppEnv>()

app.use(renderer)

app.get('/', (c) => {
  return c.render(<h1>Hello! Hono!</h1>)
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
    const result = await applyEvent(c.env.DB, parsed.event, Date.now())
    if (result === 'too_old') return c.json({ error: 'at is 12 hours old or older' }, 422)
    return c.json({ ok: true })
  },
)

app.get('/api/sessions', async (c) => {
  return c.json({ sessions: await listSessions(c.env.DB, Date.now()) })
})

export default {
  fetch: app.fetch,
  async scheduled(_controller: ScheduledController, env: Bindings) {
    await deleteStale(env.DB, Date.now())
  },
} satisfies ExportedHandler<Bindings>
