import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('../send-event.mjs', import.meta.url))
const events = {
  SessionStart: 'start',
  UserPromptSubmit: 'prompt',
  Stop: 'stop',
  StopFailure: 'stop',
  SessionEnd: 'end',
}

async function fixture(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'dashboard-hook-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe' })
  git('init', '-b', 'feat/v0.6.25')
  git('config', 'user.email', 'test@example.test')
  git('config', 'user.name', 'Test User')
  git('-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'Fixture')
  git('remote', 'add', 'origin', 'git@github.com:teamony-labs/x.git')

  const transcript = join(cwd, 'transcript.jsonl')
  await writeFile(transcript, [
    { version: 'old', type: 'assistant', message: { model: 'old' } },
    { version: '2.1.331', type: 'user', message: { content: '日本語'.repeat(8000) } },
    { type: 'assistant', message: { model: 'claude-opus-5-5' } },
  ].map(line => JSON.stringify(line)).join('\n') + '\n{"partial":')

  const requests = []
  let respond = true
  let status = 204
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    requests.push({
      method: req.method,
      path: req.url,
      auth: req.headers.authorization,
      type: req.headers['content-type'],
      body: JSON.parse(Buffer.concat(chunks).toString()),
    })
    if (respond) res.writeHead(status).end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    server.closeAllConnections()
    return new Promise(resolve => server.close(resolve))
  })

  async function run(hook, extra = {}, env = {}) {
    const input = {
      hook_event_name: hook,
      session_id: 'session-fixture',
      transcript_path: transcript,
      cwd,
      ...extra,
    }
    return new Promise((resolve, reject) => {
      const child = execFile(process.execPath, [script], {
        timeout: 2500,
        env: {
          ...process.env,
          AI_DASHBOARD_URL: `http://127.0.0.1:${server.address().port}`,
          AI_DASHBOARD_TOKEN: 'test-token',
          AI_DASHBOARD_ORG: 'teamony-labs',
          CLAUDE_PLUGIN_DATA: join(cwd, 'plugin-data'),
          AI_DASHBOARD_DEBUG: undefined,
          ...env,
        },
      }, (error, stdout, stderr) => {
        try {
          assert.ifError(error)
          assert.equal(stdout, '')
          // Only a hook run with AI_DASHBOARD_DEBUG=1 may write to stderr.
          if (env.AI_DASHBOARD_DEBUG !== '1') assert.equal(stderr, '')
          resolve(stderr)
        } catch (failure) {
          reject(failure)
        }
      })
      child.stdin.on('error', reject)
      child.stdin.end(typeof extra === 'string' ? extra : JSON.stringify(input))
    })
  }
  return {
    git,
    run,
    requests,
    hang: () => { respond = false },
    answer: code => { status = code },
  }
}

test('A7 sends only the event fields and redacts before taking 80 code points', async t => {
  const { run, requests } = await fixture(t)
  const prefix = '𠮷'.repeat(72)
  const before = Date.now()
  await run('UserPromptSubmit', {
    prompt: `\r\n \n${prefix} ghp_TESTVALUE12345678901234567890 tail\nsecond line`,
  })
  assert.equal(requests.length, 1)
  const [{ body, ...request }] = requests
  assert.deepEqual(request, {
    method: 'POST',
    path: '/api/events',
    auth: 'Bearer test-token',
    type: 'application/json',
  })
  assert.ok(Number.isInteger(body.at) && body.at >= before && body.at <= Date.now())
  assert.deepEqual(body, {
    session_id: 'session-fixture',
    event: 'prompt',
    at: body.at,
    person: { email: 'test@example.test', name: 'Test User' },
    repo: 'teamony-labs/x',
    branch: 'feat/v0.6.25',
    app_version: '0.6.25',
    tool: 'claude-code',
    tool_version: '2.1.331',
    model: 'claude-opus-5-5',
    task: `${prefix} *** tai`,
    task_kind: 'real',
  })

  await run('UserPromptSubmit', { session_id: 'url-fixture', prompt: ' See https://u:pass@host.test/details\nnext' })
  assert.equal(requests[1].body.task, 'See https://u:***@host.test/details')
  await run('UserPromptSubmit', {
    session_id: 'tokens-fixture',
    prompt: 'sk-demo ghp-demo gho_demo github_pat_demo xox-demo AKIAdemo Bearer abc! ' +
      'aB0_-+/='.repeat(4),
  })
  assert.equal(requests[2].body.task, '*** ghp-demo *** *** *** *** Bearer *** ***')
  await run('UserPromptSubmit', { session_id: 'slash-fixture', prompt: '/review ghp_hidden' })
  assert.equal(requests[3].body.task, '/review')
  assert.equal(requests[3].body.task_kind, 'slash')
})

test('redacts the whole URL password when it contains @', async t => {
  const { run, requests } = await fixture(t)
  for (const [index, [prompt, task]] of [
    ['See https://u:p@ss@host.test/details', 'See https://u:***@host.test/details'],
    ['https://u:@lead@@mid@tail@@host.test', 'https://u:***@host.test'],
    ['postgres://u:a@b@db1,redis://v:c@d@db2/0', 'postgres://u:***@db1,redis://v:***@db2/0'],
    ['https://u:p@ss@host.test/@scope mail a@b.test', 'https://u:***@host.test/@scope mail a@b.test'],
  ].entries()) {
    await run('UserPromptSubmit', { session_id: `at-fixture-${index}`, prompt })
    assert.equal(requests.at(-1).body.task, task)
  }
})

test('A8 registers five async commands and sends each event silently', async t => {
  const manifest = JSON.parse(await readFile(new URL('../hooks/hooks.json', import.meta.url)))
  assert.deepEqual(Object.keys(manifest.hooks).sort(), Object.keys(events).sort())
  const { run, requests } = await fixture(t)
  for (const [hook, event] of Object.entries(events)) {
    assert.deepEqual(manifest.hooks[hook], [{
      hooks: [{
        type: 'command',
        command: 'node "${CLAUDE_PLUGIN_ROOT}/send-event.mjs"',
        async: true,
      }],
    }])
    await run(hook, hook === 'SessionStart' ? { model: 'start-model' } : {})
    const body = requests.at(-1).body
    assert.equal(body.event, event)
    assert.ok(!Object.hasOwn(body, 'task'))
    if (hook === 'SessionStart') assert.equal(body.model, 'start-model')
  }
  await run('SessionStart', { source: 'compact', transcript_path: null })
  assert.equal(requests.at(-1).body.event, 'compact')
  assert.ok(!Object.hasOwn(requests.at(-1).body, 'model'))
  assert.ok(!Object.hasOwn(requests.at(-1).body, 'tool_version'))
  assert.equal(requests.length, 6)
})

test('A8 skips ineligible origins and bad input, then times out without retrying', async t => {
  const { git, run, requests, hang } = await fixture(t)
  for (const origin of [
    'https://github.com/other/x.git',
    'https://github.com.example.test/teamony-labs/x.git',
    'git@github.com:teamony-labs-other/x.git',
  ]) {
    git('remote', 'set-url', 'origin', origin)
    await run('UserPromptSubmit', { prompt: 'private task' })
  }
  git('remote', 'remove', 'origin')
  await run('Stop')
  git('remote', 'add', 'origin', 'https://github.com/teamony-labs/x')
  await run('Stop', 'not JSON')
  await run('Stop', { session_id: '' })
  await run('Stop', {}, { AI_DASHBOARD_TOKEN: '' })
  assert.equal(requests.length, 0)

  await run('Stop')
  assert.equal(requests[0].body.repo, 'teamony-labs/x')
  git('remote', 'set-url', 'origin', 'ssh://git@github.com/example/x.git')
  git('branch', '-m', 'VideoChange_Ver2')
  await run('Stop', {}, { AI_DASHBOARD_ORG: 'example' })
  assert.equal(requests[1].body.repo, 'example/x')
  assert.ok(!Object.hasOwn(requests[1].body, 'app_version'))

  hang()
  await run('Stop', {}, { AI_DASHBOARD_ORG: 'example' })
  assert.equal(requests.length, 3)
})

test('only the first slash before the first real prompt has a task', async t => {
  const { run, requests } = await fixture(t)
  for (const prompt of ['/review arguments', '/help', 'First real task', 'Private followup', '/status']) {
    await run('UserPromptSubmit', { prompt })
  }
  assert.deepEqual(requests.map(({ body }) => [body.event, body.task, body.task_kind]), [
    ['prompt', '/review', 'slash'],
    ['prompt', undefined, undefined],
    ['prompt', 'First real task', 'real'],
    ['prompt', undefined, undefined],
    ['prompt', undefined, undefined],
  ])
  await run('SessionEnd')
  await run('SessionStart', { source: 'resume' })
  await run('UserPromptSubmit', { prompt: 'Private followup after resume' })
  assert.ok(!Object.hasOwn(requests.at(-1).body, 'task'))
})

test('concurrent hooks claim one task and missing plugin data omits task', async t => {
  const { run, requests } = await fixture(t)
  await Promise.all([
    run('UserPromptSubmit', { prompt: 'First candidate' }),
    run('UserPromptSubmit', { prompt: 'Second candidate' }),
  ])
  assert.equal(requests.length, 2)
  assert.equal(requests.filter(({ body }) => Object.hasOwn(body, 'task')).length, 1)
  await run('UserPromptSubmit', { session_id: 'no-data', prompt: 'Private prompt' }, { CLAUDE_PLUGIN_DATA: '' })
  assert.equal(requests.length, 3)
  assert.ok(!Object.hasOwn(requests[2].body, 'task'))
})

test('AI_DASHBOARD_DEBUG=1 writes one reason line without the token; otherwise silent', async t => {
  const { git, run, requests, hang, answer } = await fixture(t)
  async function check(reason, { hook = 'Stop', extra = {}, env = {} } = {}) {
    // The git cases must not pick up the config of the person running the tests.
    const base = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', ...env }
    await run(hook, extra, base)
    await run(hook, extra, { ...base, AI_DASHBOARD_DEBUG: '0' })
    const stderr = await run(hook, extra, { ...base, AI_DASHBOARD_DEBUG: '1' })
    assert.equal(stderr, `ai-dashboard: ${reason}\n`)
  }
  const outside = '送らない: origin が対象の外（GitHub の teamony-labs の repo でない）'

  await check('送らない: AI_DASHBOARD_URL が無い', { env: { AI_DASHBOARD_URL: '' } })
  await check('送らない: AI_DASHBOARD_TOKEN が無い', { env: { AI_DASHBOARD_TOKEN: '' } })
  await check('送らない: AI_DASHBOARD_URL と AI_DASHBOARD_TOKEN が無い', {
    env: { AI_DASHBOARD_URL: '', AI_DASHBOARD_TOKEN: '' },
  })
  await check('失敗: 入力の読み取りで例外（SyntaxError）', { extra: 'secret-input' })
  await check('送らない: 入力の hook_event_name が対象の外', { hook: 'PostToolUse' })
  await check('送らない: 入力に session_id か cwd が無い', { extra: { session_id: '' } })

  git('remote', 'set-url', 'origin', 'https://user:secret-password@github.com/other/x.git')
  await check(outside)
  git('remote', 'set-url', 'origin', 'https://github.com/teamony-labs/..')
  await check(outside)
  git('remote', 'remove', 'origin')
  await check('失敗: git remote get-url origin の実行で例外（Error 終了コード 2）')
  git('remote', 'add', 'origin', 'https://github.com/teamony-labs/x')

  git('config', '--unset', 'user.name')
  await check('送らない: git config の user.name が無い')
  git('config', '--unset', 'user.email')
  await check('送らない: git config の user.email と user.name が無い')
  git('config', 'user.email', '')
  git('config', 'user.name', 'Test User')
  await check('送らない: git config の user.email が無い')
  git('config', 'user.email', 'test@example.test')

  // The messages of these exceptions quote the token or the URL.
  for (const token of ['secret-token-ここに入れる', 'secret-token\nnext']) {
    await check('失敗: AI_DASHBOARD_TOKEN に HTTP ヘッダーに使えない文字がある', {
      env: { AI_DASHBOARD_TOKEN: token },
    })
  }
  await check('失敗: AI_DASHBOARD_URL の読み取りで例外（TypeError ERR_INVALID_URL）', {
    env: { AI_DASHBOARD_URL: 'secret-url' },
  })
  await check('失敗: 送信で例外（TypeError）', {
    env: { AI_DASHBOARD_URL: 'http://user:secret-password@127.0.0.1:9' },
  })
  const closed = createServer()
  await new Promise(resolve => closed.listen(0, '127.0.0.1', resolve))
  const closedUrl = `http://127.0.0.1:${closed.address().port}`
  await new Promise(resolve => closed.close(resolve))
  await check('失敗: 送信で例外（TypeError ECONNREFUSED）', { env: { AI_DASHBOARD_URL: closedUrl } })
  assert.equal(requests.length, 0)

  await check('送った（応答 204）')
  answer(401)
  await check('失敗: 受け付けられなかった（応答 401）')
  hang()
  await check('失敗: 送信で例外（TimeoutError）')
})
