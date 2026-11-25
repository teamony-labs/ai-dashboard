// The acceptance conditions of docs/team-ai-dashboard.md (1–4, and the sender half of 5),
// run against the real Worker and miniflare's D1. Each case is an arrival order of
// events whose `at` (the member's clock) says what really happened.

import { createExecutionContext } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HOUR, T0, arrive, permutations, post, rowsInD1, runCron, session, sessions, setNow } from './helpers'

let n = 0
let sid = ''
beforeEach(() => {
  sid = `s${++n}`
  setNow(T0)
})
afterEach(() => {
  vi.useRealTimers()
})

const at = (s: number) => T0 - 60_000 + s * 1000
const start = (s: number, extra = {}) => ({ session_id: sid, event: 'start', at: at(s), ...extra })
const compact = (s: number) => ({ session_id: sid, event: 'compact', at: at(s) })
const prompt = (s: number, extra = {}) => ({ session_id: sid, event: 'prompt', at: at(s), ...extra })
const real = (s: number, task: string) => prompt(s, { task, task_kind: 'real' })
const slash = (s: number, task: string) => prompt(s, { task, task_kind: 'slash' })
const stop = (s: number, extra = {}) => ({ session_id: sid, event: 'stop', at: at(s), ...extra })
const end = (s: number) => ({ session_id: sid, event: 'end', at: at(s) })

describe('A1: the newest event by the member clock decides the state', () => {
  it.each(permutations(['start', 'prompt', 'stop']))('start, prompt, stop arriving as %s, %s, %s -> waiting', async (...order) => {
    const evs = { start: start(1), prompt: real(2, 'fix'), stop: stop(3) }
    await arrive(...order.map((k) => evs[k as keyof typeof evs]))
    expect((await session(sid))?.state).toBe('waiting')
  })

  it('start, prompt, stop arriving in reverse -> waiting', async () => {
    await arrive(stop(3), real(2, 'fix'), start(1))
    expect((await session(sid))?.state).toBe('waiting')
  })

  it.each(permutations(['start', 'prompt', 'compact']))(
    'a newer compact never moves the state: %s, %s, %s -> working',
    async (...order) => {
      const evs = { start: start(1), prompt: real(2, 'fix'), compact: compact(3) }
      await arrive(...order.map((k) => evs[k as keyof typeof evs]))
      expect((await session(sid))?.state).toBe('working')
    },
  )

  it('prompt, then a newer compact, then the old start -> working', async () => {
    await arrive(real(2, 'fix'), compact(3), start(1))
    expect((await session(sid))?.state).toBe('working')
  })

  it.each([
    ['stop then end', ['stop', 'end']],
    ['end then stop', ['end', 'stop']],
  ])('stop and end in the same millisecond (%s) -> ended', async (_name, order) => {
    const evs = { stop: stop(5), end: end(5) }
    await arrive(start(1), real(2, 'fix'), ...order.map((k) => evs[k as keyof typeof evs]))
    expect((await session(sid))?.state).toBe('ended')
  })

  it('start and prompt in the same millisecond, prompt first -> working', async () => {
    await arrive(real(1, 'fix'), start(1))
    expect((await session(sid))?.state).toBe('working')
  })
})

describe('A2: an old event never brings an ended session back', () => {
  it('end, then a prompt older than the end -> ended', async () => {
    await arrive(start(1), real(2, 'fix'), end(4), prompt(3))
    expect((await session(sid))?.state).toBe('ended')
  })

  it('end, then a start older than the end -> ended', async () => {
    await arrive(end(4), start(1))
    expect((await session(sid))?.state).toBe('ended')
  })

  it('resume: a start and a prompt newer than the end -> working', async () => {
    await arrive(start(1), real(2, 'fix'), end(4), start(5), prompt(6))
    expect((await session(sid))?.state).toBe('working')
  })

  it('resume where the prompt arrives before its start -> working', async () => {
    await arrive(start(1), real(2, 'fix'), end(4), prompt(6), start(5))
    expect((await session(sid))?.state).toBe('working')
  })
})

describe('A3: the task is the first request', () => {
  it('the second request arrives first -> the task is the first request', async () => {
    await arrive(real(3, 'second'), real(2, 'first'))
    const s = await session(sid)
    expect(s?.task).toBe('first')
    expect(s?.task_kind).toBe('real')
  })

  it('/review, then a real request -> the real request replaces it', async () => {
    await arrive(start(1), slash(2, '/review'))
    expect((await session(sid))?.task).toBe('/review')
    await arrive(stop(3), real(4, 'fix the login'))
    const s = await session(sid)
    expect(s?.task).toBe('fix the login')
    expect(s?.task_kind).toBe('real')
  })

  it('a real request arriving before an older slash command keeps the real request', async () => {
    await arrive(real(4, 'fix the login'), slash(2, '/review'))
    expect((await session(sid))?.task).toBe('fix the login')
  })

  it('two slash commands in reverse -> the first slash command', async () => {
    await arrive(slash(4, '/compact'), slash(2, '/review'))
    const s = await session(sid)
    expect(s?.task).toBe('/review')
    expect(s?.task_kind).toBe('slash')
  })

  it('a later prompt without a task moves the state and keeps the task', async () => {
    await arrive(start(1), real(2, 'first'), stop(3))
    setNow(T0 + HOUR)
    await arrive(prompt(4))
    const s = await session(sid)
    expect(s?.state).toBe('working')
    expect(s?.task).toBe('first')
    expect(s?.seen_at).toBe(T0 + HOUR)
  })
})

describe('A4: freshness follows the Worker clock', () => {
  it('a row the Worker has not moved for more than 12 hours is hidden, then deleted by the cron', async () => {
    await arrive(start(1))
    setNow(T0 + 12 * HOUR)
    expect(await session(sid)).toBeDefined()
    await runCron()
    expect(await rowsInD1(sid)).toBe(1)

    setNow(T0 + 12 * HOUR + 1)
    expect(await session(sid)).toBeUndefined()
    expect(await rowsInD1(sid)).toBe(1)
    await runCron()
    expect(await rowsInD1(sid)).toBe(0)
  })

  it('an event whose at is 12 hours old by the Worker clock makes no row', async () => {
    const res = await post({ session_id: sid, event: 'start', at: T0 - 12 * HOUR })
    expect(res.status).toBe(422)
    expect(await rowsInD1(sid)).toBe(0)

    await arrive({ session_id: sid, event: 'start', at: T0 - 12 * HOUR + 1 })
    expect(await rowsInD1(sid)).toBe(1)
  })

  it('an old event after the cron deleted the row does not bring it back', async () => {
    await arrive(start(1), real(2, 'fix'))
    setNow(T0 + 13 * HOUR)
    await runCron()
    expect(await post(stop(3))).toHaveProperty('status', 422)
    expect(await rowsInD1(sid)).toBe(0)
    expect(await session(sid)).toBeUndefined()
  })

  it.each([
    ['an hour ahead', HOUR],
    ['an hour behind', -HOUR],
  ])('a member clock %s still makes a row that is listed', async (_name, skew) => {
    await arrive({ session_id: sid, event: 'prompt', at: T0 + skew, task: 'fix', task_kind: 'real' })
    const s = await session(sid)
    expect(s?.state).toBe('working')
    expect(s?.seen_at).toBe(T0)
  })

  it('an event that moves the row keeps it fresh', async () => {
    await arrive(start(1))
    setNow(T0 + 11 * HOUR)
    await arrive({ session_id: sid, event: 'prompt', at: T0 + 11 * HOUR })
    setNow(T0 + 20 * HOUR)
    await runCron()
    expect((await session(sid))?.state).toBe('working')
  })
})

describe('A5 (sender half): POST /api/events is guarded', () => {
  it('no token -> 401', async () => {
    expect((await post(start(1), null)).status).toBe(401)
    expect(await rowsInD1(sid)).toBe(0)
  })

  it('a wrong token -> 401', async () => {
    expect((await post(start(1), 'nope')).status).toBe(401)
    expect(await rowsInD1(sid)).toBe(0)
  })

  it.each([
    'someone/x',
    'teamony-labs-evil/x',
    'evil-teamony-labs/x',
    'teamony-labs',
    'teamony-labs/',
    'teamony-labs/x/y',
    ' teamony-labs/x',
    'teamony-labs/x ',
    "'teamony-labs/x'",
    'https://github.com/teamony-labs/x',
    'git@github.com:teamony-labs/x.git',
  ])('repo %j outside teamony-labs -> 400', async (repo) => {
    expect((await post({ ...start(1), repo })).status).toBe(400)
    expect(await rowsInD1(sid)).toBe(0)
  })

  it('without AI_DASHBOARD_ORG the owner defaults to teamony-labs', async () => {
    const { default: worker } = await import('../src/index')
    const req = (repo: string) =>
      new Request('http://worker/api/events', {
        method: 'POST',
        headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
        body: JSON.stringify({ ...start(1), repo }),
      })
    const noOrg = { ...env, AI_DASHBOARD_ORG: undefined } as unknown as typeof env
    expect((await worker.fetch(req('someone/x'), noOrg, createExecutionContext())).status).toBe(400)
    expect((await worker.fetch(req('teamony-labs/x'), noOrg, createExecutionContext())).status).toBe(200)
  })

  it('the owner is compared without case', async () => {
    expect((await post({ ...start(1), repo: 'Teamony-Labs/x' })).status).toBe(200)
  })
})

describe('fields: fill when empty, newest event wins, missing keeps the value', () => {
  it('an older event does not overwrite a newer value, but fills an empty one', async () => {
    await arrive(
      stop(3, { model: 'claude-opus-5-5', tool: 'claude-code', tool_version: '2.1.331' }),
      start(1, { model: 'claude-sonnet-5-5', branch: 'feat/v0.6.25', app_version: '0.6.25', person: { email: 'a@example.com', name: 'A' } }),
    )
    const s = await session(sid)
    expect(s).toMatchObject({
      model: 'claude-opus-5-5',
      tool: 'claude-code',
      tool_version: '2.1.331',
      branch: 'feat/v0.6.25',
      app_version: '0.6.25',
      person: { email: 'a@example.com', name: 'A' },
      repo: 'teamony-labs/x',
    })
  })

  it('a newer event replaces the value; an event without the field keeps it', async () => {
    await arrive(start(1, { branch: 'main', model: 'claude-opus-5-5' }), prompt(2, { task: 'fix', task_kind: 'real', branch: 'feat/v1.2' }))
    await arrive(stop(3))
    const s = await session(sid)
    expect(s?.branch).toBe('feat/v1.2')
    expect(s?.model).toBe('claude-opus-5-5')
  })
})

describe('GET /api/sessions', () => {
  it('lists working, waiting, ended, then the newest first', async () => {
    await env.DB.prepare('DELETE FROM sessions').run()
    const base = { repo: 'teamony-labs/x' }
    await arrive({ ...base, session_id: 'e', event: 'end', at: T0 })
    await arrive({ ...base, session_id: 'w1', event: 'start', at: T0 })
    setNow(T0 + 1000)
    await arrive({ ...base, session_id: 'w2', event: 'stop', at: T0 })
    await arrive({ ...base, session_id: 'r', event: 'prompt', at: T0 })
    expect((await sessions()).map((s) => s.session_id)).toEqual(['r', 'w2', 'w1', 'e'])
  })
})

describe('the task is at most 80 characters (code points)', () => {
  it('80 code points are accepted, including characters outside the BMP', async () => {
    const task = '😀'.repeat(40) + 'あ'.repeat(40)
    await arrive(real(1, task))
    expect((await session(sid))?.task).toBe(task)
  })

  it('81 code points -> 400 and no row', async () => {
    expect((await post(real(1, 'あ'.repeat(81)))).status).toBe(400)
    expect(await rowsInD1(sid)).toBe(0)
  })
})

describe('POST /api/events rejects a malformed body', () => {
  it.each([
    ['not JSON', 'nope'],
    ['an array', '[]'],
    ['no session_id', JSON.stringify({ event: 'start', at: T0, repo: 'teamony-labs/x' })],
    ['an unknown event', JSON.stringify({ session_id: 'x', event: 'pause', at: T0, repo: 'teamony-labs/x' })],
    ['at as a string', JSON.stringify({ session_id: 'x', event: 'start', at: String(T0), repo: 'teamony-labs/x' })],
    ['at with a fraction', JSON.stringify({ session_id: 'x', event: 'start', at: T0 + 0.5, repo: 'teamony-labs/x' })],
    ['task without task_kind', JSON.stringify({ session_id: 'x', event: 'prompt', at: T0, repo: 'teamony-labs/x', task: 'a' })],
    ['an unknown task_kind', JSON.stringify({ session_id: 'x', event: 'prompt', at: T0, repo: 'teamony-labs/x', task: 'a', task_kind: 'x' })],
    ['task on a stop', JSON.stringify({ session_id: 'x', event: 'stop', at: T0, repo: 'teamony-labs/x', task: 'a', task_kind: 'real' })],
    ['model as a number', JSON.stringify({ session_id: 'x', event: 'start', at: T0, repo: 'teamony-labs/x', model: 5 })],
    ['person as a string', JSON.stringify({ session_id: 'x', event: 'start', at: T0, repo: 'teamony-labs/x', person: 'a' })],
  ])('%s -> 400', async (_name, body) => {
    const { exports } = await import('cloudflare:workers')
    const res = await exports.default.fetch('http://worker/api/events', {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body,
    })
    expect(res.status).toBe(400)
  })
})
