// The acceptance conditions of docs/team-ai-dashboard.md for the page: the viewer half of 5, and 6.

import { createExecutionContext } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HOUR, T0, arrive, basic, post, rowsInD1, runCron, setNow, view } from './helpers'

const MIN = 60 * 1000
const DAY = 24 * HOUR

beforeEach(async () => {
  setNow(T0)
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sessions'),
    env.DB.prepare('DELETE FROM daily_senders'),
    env.DB.prepare('DELETE FROM daily_views'),
  ])
})
afterEach(() => {
  vi.useRealTimers()
})

async function page(path = '/'): Promise<string> {
  const res = await view(path)
  expect(res.status).toBe(200)
  return res.text()
}

/** The cells of each table row of the sessions, in page order. */
function rows(html: string): string[][] {
  return [...html.matchAll(/<tr class="state-[a-z]+">(.*?)<\/tr>/gs)].map((m) =>
    [...m[1].matchAll(/<td>(.*?)<\/td>/gs)].map((c) => c[1]),
  )
}

const viewDays = async () =>
  (await env.DB.prepare('SELECT COUNT(*) AS n FROM daily_views').first<{ n: number }>())!.n

const footer = (html: string) => /<footer>(.*?)<\/footer>/s.exec(html)![1]

describe('A5 (viewer half): the page and GET /api/sessions are guarded', () => {
  it.each(['/', '/?auto=1', '/api/sessions'])('GET %s without a password -> 401', async (path) => {
    const res = await view(path, null)
    expect(res.status).toBe(401)
    expect(res.headers.get('www-authenticate')).toMatch(/^Basic /)
  })

  it.each(['/', '/api/sessions'])('GET %s with a wrong password -> 401', async (path) => {
    expect((await view(path, 'nope')).status).toBe(401)
    expect((await view(path, '')).status).toBe(401)
  })

  it('GET /api/sessions without a password does not show the task', async () => {
    await arrive({ session_id: 's', event: 'prompt', at: T0, task: 'secret plan', task_kind: 'real' })
    expect(await (await view('/api/sessions', null)).text()).not.toContain('secret plan')
  })

  it('any user name with the shared password -> 200', async () => {
    const { exports } = await import('cloudflare:workers')
    for (const user of ['team', 'a@example.com', '']) {
      const res = await exports.default.fetch('http://worker/', { headers: { authorization: basic('test-password', user) } })
      expect(res.status).toBe(200)
    }
  })

  it('a 401 does not count as an opened day', async () => {
    await view('/', null)
    await view('/', 'nope')
    expect(await viewDays()).toBe(0)
  })

  it('without VIEW_PASSWORD the page and the API refuse everyone', async () => {
    const { default: worker } = await import('../src/index')
    const noPassword = { ...env, VIEW_PASSWORD: '' } as unknown as typeof env
    for (const path of ['/', '/api/sessions']) {
      const req = new Request(`http://worker${path}`, { headers: { authorization: basic('') } })
      expect((await worker.fetch(req, noPassword, createExecutionContext())).status).toBe(500)
    }
  })
})

describe('A6: the page', () => {
  const full = {
    session_id: 'full',
    event: 'prompt',
    at: T0 - 3 * MIN,
    person: { email: 'a@example.com', name: 'Aiko' },
    repo: 'teamony-labs/aws-td',
    branch: 'feat/v0.6.25',
    app_version: '0.6.25',
    tool: 'claude-code',
    tool_version: '2.1.331',
    model: 'claude-opus-5-5',
    task: 'ログインの直し',
    task_kind: 'real',
  }

  it('shows every column of a row, and the two numbers at the bottom', async () => {
    setNow(T0 - 3 * MIN)
    await arrive(full)
    setNow(T0)
    const html = await page()
    expect(rows(html)).toEqual([
      ['Aiko', '動いている', 'teamony-labs/aws-td', 'feat/v0.6.25', '0.6.25', 'ログインの直し', 'Claude Code 2.1.331 / Opus 5.5', '3分前'],
    ])
    expect(footer(html)).toContain('直近7日に送ってきた人: 1人')
    expect(footer(html)).toContain('直近7日でページが開かれた日: 1日')
  })

  it('reloads itself every 30 seconds to /?auto=1, without a script', async () => {
    const html = await page()
    expect(html).toContain('<meta http-equiv="refresh" content="30; url=/?auto=1"/>')
    expect(html).not.toMatch(/<script/i)
  })

  it('lists working, waiting, ended, then the newest first', async () => {
    const base = { repo: 'teamony-labs/x', at: T0 }
    await arrive({ ...base, session_id: 'e', event: 'end', person: { name: 'E' } })
    await arrive({ ...base, session_id: 'w1', event: 'start', person: { name: 'W1' } })
    setNow(T0 + MIN)
    await arrive({ ...base, session_id: 'w2', event: 'stop', person: { name: 'W2' } })
    await arrive({ ...base, session_id: 'r', event: 'prompt', person: { name: 'R' } })
    setNow(T0 + 2 * MIN)
    expect(rows(await page()).map((r) => [r[0], r[1]])).toEqual([
      ['R', '動いている'],
      ['W2', '入力待ち'],
      ['W1', '入力待ち'],
      ['E', '終了'],
    ])
  })

  it('a working row the Worker has not moved for 60 minutes says so', async () => {
    await arrive({ session_id: 'quiet', event: 'prompt', at: T0 })
    setNow(T0 + 60 * MIN - 1)
    expect(rows(await page())[0][1]).toBe('動いている')
    setNow(T0 + 60 * MIN)
    expect(rows(await page())[0][1]).toBe('動いている（60分 知らせなし）')
  })

  it('a waiting row does not get the 60-minute note', async () => {
    await arrive({ session_id: 'idle', event: 'stop', at: T0 })
    setNow(T0 + 2 * HOUR)
    expect(rows(await page())[0][1]).toBe('入力待ち')
  })

  it.each([
    [0, '1分以内'],
    [59 * 1000, '1分以内'],
    [MIN, '1分前'],
    [59 * MIN, '59分前'],
    [HOUR, '1時間前'],
    [11 * HOUR + 59 * MIN, '11時間前'],
  ])('the last move %i ms ago reads %s', async (ms, text) => {
    await arrive({ session_id: 't', event: 'stop', at: T0 })
    setNow(T0 + ms)
    expect(rows(await page())[0][7]).toBe(text)
  })

  it.each([
    ['claude-opus-5-5', 'Opus 5.5'],
    ['claude-sonnet-5-5', 'Sonnet 5.5'],
    ['claude-haiku-4-5', 'Haiku 4.5'],
    ['claude-opus-5-5-20261101', 'claude-opus-5-5-20261101'],
    ['gpt-5', 'gpt-5'],
  ])('model %s reads %s', async (model, text) => {
    await arrive({ session_id: 'm', event: 'start', at: T0, tool: 'claude-code', tool_version: '2.1.331', model })
    expect(rows(await page())[0][6]).toBe(`Claude Code 2.1.331 / ${text}`)
  })

  it('fields the hook could not get read ?, and a missing app version or task stays empty', async () => {
    await arrive({ session_id: 'bare', event: 'start', at: T0 })
    expect(rows(await page())[0]).toEqual(['?', '入力待ち', 'teamony-labs/x', '?', '', '', '? / ?', '1分以内'])
  })

  it('shows the email when the name is missing', async () => {
    await arrive({ session_id: 'mail', event: 'start', at: T0, person: { email: 'b@example.com' } })
    expect(rows(await page())[0][0]).toBe('b@example.com')
  })

  it('escapes what the members sent', async () => {
    await arrive({ session_id: 'x', event: 'prompt', at: T0, task: '<img src=x onerror=alert(1)>', task_kind: 'real', branch: '<b>' })
    const html = await page()
    expect(html).not.toContain('<img src=x')
    expect(html).not.toContain('<b>')
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;')
  })

  it('says so when there is no session', async () => {
    expect(await page()).toContain('12時間以内に動いた作業はありません')
  })
})

describe('A6: the two numbers at the bottom', () => {
  it('/?auto=1 does not count as an opened day', async () => {
    await page('/?auto=1')
    expect(await viewDays()).toBe(0)
    expect(footer(await page('/?auto=1'))).toContain('直近7日でページが開かれた日: 0日')
  })

  it('an opened day is counted once, by the day in Japan time', async () => {
    // T0 is 18:00 in Japan; the next day there starts 6 hours later.
    await page()
    await page()
    setNow(T0 + 6 * HOUR - 1)
    expect(footer(await page())).toContain('直近7日でページが開かれた日: 1日')
    setNow(T0 + 6 * HOUR)
    expect(footer(await page())).toContain('直近7日でページが開かれた日: 2日')
  })

  it('counts the last 7 days, today included', async () => {
    await page()
    setNow(T0 + 6 * DAY)
    expect(footer(await page('/?auto=1'))).toContain('直近7日でページが開かれた日: 1日')
    setNow(T0 + 7 * DAY)
    expect(footer(await page('/?auto=1'))).toContain('直近7日でページが開かれた日: 0日')
  })

  it('counts each member who sent an accepted event once', async () => {
    const ev = (id: string, email?: string) => ({ session_id: id, event: 'start', at: T0, person: email ? { email } : undefined })
    await arrive(ev('a1', 'a@example.com'), ev('a2', 'A@Example.com'), ev('b1', 'b@example.com'), ev('n1'))
    setNow(T0 + DAY)
    await arrive({ ...ev('a3', 'a@example.com'), at: T0 + DAY })
    expect(footer(await page('/?auto=1'))).toContain('直近7日に送ってきた人: 2人')
  })

  it('a refused event does not count its sender', async () => {
    expect((await post({ session_id: 'old', event: 'start', at: T0 - 12 * HOUR, person: { email: 'c@example.com' } })).status).toBe(422)
    expect((await post({ session_id: 'out', event: 'start', at: T0, repo: 'someone/x', person: { email: 'd@example.com' } })).status).toBe(400)
    expect(footer(await page('/?auto=1'))).toContain('直近7日に送ってきた人: 0人')
  })

  it('when the sender count fails, the row is not written either', async () => {
    await env.DB.prepare(
      "CREATE TRIGGER fail_sender BEFORE INSERT ON daily_senders WHEN NEW.email = 'boom@example.com' BEGIN SELECT RAISE(ABORT, 'boom'); END",
    ).run()
    try {
      const res = await post({ session_id: 'boom', event: 'start', at: T0, person: { email: 'boom@example.com' } })
      expect(res.status).toBe(500)
      expect(await rowsInD1('boom')).toBe(0)
    } finally {
      await env.DB.prepare('DROP TRIGGER fail_sender').run()
    }
  })

  it('the cron deletes usage rows older than 30 days', async () => {
    await arrive({ session_id: 'u', event: 'start', at: T0, person: { email: 'a@example.com' } })
    await page()
    const count = async () =>
      (await env.DB.prepare('SELECT (SELECT COUNT(*) FROM daily_senders) + (SELECT COUNT(*) FROM daily_views) AS n').first<{ n: number }>())!.n
    setNow(T0 + 29 * DAY)
    await runCron()
    expect(await count()).toBe(2)
    setNow(T0 + 30 * DAY)
    await runCron()
    expect(await count()).toBe(0)
  })
})
