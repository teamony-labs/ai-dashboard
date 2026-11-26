import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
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

  // Resolves with what the hook wrote to stdout and stderr, and how long it took.
  async function exec(hook, extra = {}, env = {}) {
    const input = {
      hook_event_name: hook,
      session_id: 'session-fixture',
      transcript_path: transcript,
      cwd,
      ...extra,
    }
    const started = performance.now()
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
          // Only a hook run with AI_DASHBOARD_DEBUG=1 may write to stderr.
          if (env.AI_DASHBOARD_DEBUG !== '1') assert.equal(stderr, '')
          resolve({ stdout, stderr, elapsed: performance.now() - started })
        } catch (failure) {
          reject(failure)
        }
      })
      child.stdin.on('error', reject)
      child.stdin.end(typeof extra === 'string' ? extra : JSON.stringify(input))
    })
  }
  async function run(hook, extra, env) {
    const { stdout, stderr } = await exec(hook, extra, env)
    assert.equal(stdout, '')
    return stderr
  }
  return {
    git,
    exec,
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

test('A8 registers the five events and sends each event silently', async t => {
  const manifest = JSON.parse(await readFile(new URL('../hooks/hooks.json', import.meta.url)))
  assert.deepEqual(Object.keys(manifest.hooks).sort(), Object.keys(events).sort())
  const { run, requests } = await fixture(t)
  for (const [hook, event] of Object.entries(events)) {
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

// docs/startup-check.md: a SessionStart other than compact runs synchronously and tells Claude why nothing was sent.
const notice = 'ai-dashboard プラグインからの知らせ'
const section = '行が出ないときの確かめ方'

// Asserts that stdout is exactly one SessionStart additionalContext and returns the text.
function context(stdout) {
  const output = JSON.parse(stdout)
  assert.deepEqual(Object.keys(output), ['hookSpecificOutput'])
  assert.deepEqual(Object.keys(output.hookSpecificOutput).sort(), ['additionalContext', 'hookEventName'])
  assert.equal(output.hookSpecificOutput.hookEventName, 'SessionStart')
  const text = output.hookSpecificOutput.additionalContext
  assert.ok(text.startsWith(notice), text)
  assert.ok(text.includes(section), text)
  return text
}

test('S1 says nothing when the start event is sent', async t => {
  const { exec, requests } = await fixture(t)
  for (const source of ['startup', 'resume', 'clear', 'fork']) {
    const { stdout } = await exec('SessionStart', { source })
    assert.equal(stdout, '')
  }
  assert.deepEqual(requests.map(({ body }) => body.event), ['start', 'start', 'start', 'start'])
})

test('S2 tells Claude when the server refuses the start event', async t => {
  const { exec, requests, answer } = await fixture(t)
  answer(401)
  for (const source of ['startup', 'resume', 'clear', 'fork']) {
    const { stdout } = await exec('SessionStart', { source })
    const text = context(stdout)
    assert.ok(text.includes('理由は「受け付けられなかった（応答 401）」です。'), text)
  }
  assert.equal(requests.length, 4)
})

test('S3 tells a token unusable in a header without the token or the URL', async t => {
  const { exec, requests } = await fixture(t)
  // An environment variable cannot carry NUL, so a newline and CR stand for the control characters.
  for (const token of ['secret-token-ここに入れる', 'secret-token\nnext', 'secret-token\r\nnext']) {
    const url = 'http://127.0.0.1:9'
    const { stdout } = await exec('SessionStart', { source: 'startup' }, { AI_DASHBOARD_TOKEN: token, AI_DASHBOARD_URL: url })
    const text = context(stdout)
    assert.ok(text.includes('理由は「AI_DASHBOARD_TOKEN に HTTP ヘッダーに使えない文字がある」です。'), text)
    for (const secret of ['secret-token', 'next', 'ここに入れる', '127.0.0.1', 'http']) {
      assert.ok(!stdout.includes(secret), secret)
    }
  }
  assert.equal(requests.length, 0)
})

test('S4 ends within 2.5 seconds when the server does not answer', async t => {
  const { exec, hang } = await fixture(t)
  hang()
  const { stdout, elapsed } = await exec('SessionStart', { source: 'startup' })
  assert.ok(elapsed < 2500, `${elapsed} ms`)
  assert.ok(context(stdout).includes('理由は「送信で例外（TimeoutError）」です。'))
})

test('S4 ends within 2.5 seconds with a slow git and a server that does not answer', async t => {
  const { exec, hang } = await fixture(t)
  hang()
  const bin = await mkdtemp(join(tmpdir(), 'dashboard-slow-git-'))
  t.after(() => rm(bin, { recursive: true, force: true }))
  const git = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
  const PATH = `${bin}${delimiter}${process.env.PATH}`
  for (const [delay, reason] of [['0.4', /送信で例外（TimeoutError）/], ['0.65', /例外（(?:TimeoutError|Error ETIMEDOUT)）/]]) {
    await writeFile(join(bin, 'git'), `#!/bin/sh\nsleep ${delay}\nexec "${git}" "$@"\n`, { mode: 0o755 })
    const { stdout, elapsed } = await exec('SessionStart', { source: 'startup' }, { PATH })
    assert.ok(elapsed < 2500, `${delay} s: ${elapsed} ms`)
    assert.match(context(stdout), reason)
  }
})

test('S5 is silent outside the org and tells a missing setting inside it', async t => {
  const { git, exec, run, requests } = await fixture(t)
  const unset = { AI_DASHBOARD_URL: '', AI_DASHBOARD_TOKEN: '' }
  for (const origin of ['https://github.com/other/x.git', 'git@github.com:teamony-labs-other/x.git']) {
    git('remote', 'set-url', 'origin', origin)
    await run('SessionStart', { source: 'startup' }, unset)
    await run('SessionStart', { source: 'startup' }, { AI_DASHBOARD_TOKEN: '' })
    await run('SessionStart', { source: 'startup' })
  }
  git('remote', 'remove', 'origin')
  await run('SessionStart', { source: 'startup' }, unset)
  git('remote', 'add', 'origin', 'https://github.com/teamony-labs/x')
  // Claude Code makes the input, so a person cannot fix a wrong one.
  await run('SessionStart', 'not JSON', unset)
  await run('SessionStart', { source: 'startup', session_id: '' }, unset)
  assert.equal(requests.length, 0)

  for (const [env, reason] of [
    [{ AI_DASHBOARD_URL: '' }, 'AI_DASHBOARD_URL が無い'],
    [{ AI_DASHBOARD_TOKEN: '' }, 'AI_DASHBOARD_TOKEN が無い'],
    [unset, 'AI_DASHBOARD_URL と AI_DASHBOARD_TOKEN が無い'],
  ]) {
    const { stdout } = await exec('SessionStart', { source: 'startup' }, env)
    assert.ok(context(stdout).includes(`理由は「${reason}」です。`))
  }
  assert.equal(requests.length, 0)
})

test('S6 the other events stay silent even when the server refuses them', async t => {
  const { run, requests, answer } = await fixture(t)
  answer(401)
  await run('SessionStart', { source: 'compact' })
  for (const hook of ['UserPromptSubmit', 'Stop', 'StopFailure', 'SessionEnd']) await run(hook)
  await run('Stop', {}, { AI_DASHBOARD_TOKEN: '' })
  assert.deepEqual(requests.map(({ body }) => body.event), ['compact', 'prompt', 'stop', 'stop', 'end'])
})

test('S7 runs SessionStart synchronously except compact and the other events asynchronously', async () => {
  const manifest = JSON.parse(await readFile(new URL('../hooks/hooks.json', import.meta.url)))
  const command = 'node "${CLAUDE_PLUGIN_ROOT}/send-event.mjs"'
  assert.deepEqual(manifest.hooks.SessionStart, [
    { matcher: 'startup|resume|clear|fork', hooks: [{ type: 'command', command, timeout: 5 }] },
    { matcher: 'compact', hooks: [{ type: 'command', command, async: true }] },
  ])
  for (const hook of Object.keys(events).filter(hook => hook !== 'SessionStart')) {
    assert.deepEqual(manifest.hooks[hook], [{ hooks: [{ type: 'command', command, async: true }] }])
  }
})
