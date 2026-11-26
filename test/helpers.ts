import { createScheduledController } from 'cloudflare:test'
import { env, exports } from 'cloudflare:workers'
import { vi } from 'vitest'
import worker from '../src/index'
import type { SessionView } from '../src/sessions'

export const HOUR = 60 * 60 * 1000
export const T0 = Date.UTC(2026, 10, 25, 9, 0, 0)

/** Sets the Worker's clock. The tests and the Worker share one isolate. */
export function setNow(ms: number) {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(ms)
}

export type Ev = Record<string, unknown>

/** POST /api/events with the test token, filling in a teamony-labs repo. */
export function post(ev: Ev, token: string | null = 'test-token') {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (token !== null) headers.authorization = `Bearer ${token}`
  return exports.default.fetch('http://worker/api/events', {
    method: 'POST',
    headers,
    body: JSON.stringify({ repo: 'teamony-labs/x', ...ev }),
  })
}

/** Posts each event in arrival order and checks every one was accepted. */
export async function arrive(...evs: Ev[]) {
  for (const ev of evs) {
    const res = await post(ev)
    if (res.status !== 200) throw new Error(`${JSON.stringify(ev)} -> ${res.status} ${await res.text()}`)
  }
}

/** `Authorization` for the viewers' shared password. The user name is not checked. */
export const basic = (password: string, user = 'team') => `Basic ${btoa(`${user}:${password}`)}`

/** GET with the viewers' password, or with none when `password` is null. */
export function view(path: string, password: string | null = 'test-password') {
  const headers: Record<string, string> = {}
  if (password !== null) headers.authorization = basic(password)
  return exports.default.fetch(`http://worker${path}`, { headers })
}

export async function sessions(): Promise<SessionView[]> {
  const res = await view('/api/sessions')
  if (res.status !== 200) throw new Error(`GET /api/sessions -> ${res.status}`)
  return ((await res.json()) as { sessions: SessionView[] }).sessions
}

export async function session(id: string): Promise<SessionView | undefined> {
  return (await sessions()).find((s) => s.session_id === id)
}

/** Runs the Worker's cron handler at the current fake time. */
export async function runCron() {
  await worker.scheduled(createScheduledController({ cron: '17 * * * *' }), env)
}

export async function rowsInD1(id: string): Promise<number> {
  const r = await env.DB.prepare('SELECT COUNT(*) AS n FROM sessions WHERE session_id = ?').bind(id).first<{ n: number }>()
  return r!.n
}

/** Every order of `xs`. */
export function permutations<T>(xs: T[]): T[][] {
  if (xs.length <= 1) return [xs]
  return xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((rest) => [x, ...rest]))
}
