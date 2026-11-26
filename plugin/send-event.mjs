import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, writeFileSync, writeSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

// The whole hook ends within 2.5 seconds from the start of the process, so git and the request share one budget.
const deadline = 2200
// Gives up after `limit` milliseconds or at the deadline, whichever is sooner, and never waits without a limit.
const within = limit => Math.max(1, Math.min(limit, Math.floor(deadline - performance.now())))

const events = new Map([
  ['SessionStart', 'start'],
  ['UserPromptSubmit', 'prompt'],
  ['Stop', 'stop'],
  ['StopFailure', 'stop'],
  ['SessionEnd', 'end'],
])

function readTranscript(path, model) {
  let toolVersion
  if (typeof path !== 'string') return { model, toolVersion }

  let file
  try {
    file = openSync(path, 'r')
    const stat = fstatSync(file)
    if (!stat.isFile()) return { model, toolVersion }

    // Keep the leading fragment in bytes until the previous block completes it.
    let offset = stat.size
    let fragment = Buffer.alloc(0)
    while (offset > 0 && (!toolVersion || !model)) {
      const size = Math.min(offset, 64 * 1024)
      offset -= size
      const block = Buffer.allocUnsafe(size)
      const length = readSync(file, block, 0, size, offset)
      if (length !== size) break
      const bytes = Buffer.concat([block, fragment])
      let end = bytes.length
      for (let newline = bytes.lastIndexOf(10); end > 0; newline = bytes.lastIndexOf(10, end - 1)) {
        if (newline < 0 && offset > 0) break
        try {
          const entry = JSON.parse(bytes.toString('utf8', newline + 1, end))
          if (!toolVersion && typeof entry?.version === 'string') toolVersion = entry.version
          if (!model && entry?.type === 'assistant' && typeof entry.message?.model === 'string') {
            model = entry.message.model
          }
        } catch {
          // The last line may still be in the course of being written.
        }
        if (newline <= 0 || (toolVersion && model)) {
          end = 0
          break
        }
        end = newline
      }
      fragment = bytes.subarray(0, end)
    }
  } catch {
    // Transcript metadata is optional.
  } finally {
    if (file !== undefined) closeSync(file)
  }
  return { model, toolVersion }
}

function describeTask(prompt) {
  if (typeof prompt !== 'string') return {}
  const redacted = prompt
    .replace(/(:\/\/[^\s/:@]+:)[^\s/]+(?=@)/g, '$1***')
    .replace(/\b(Bearer[ \t]+)\S+/gi, '$1***')
    .replace(/\b(?:sk-|ghp_|gho_|github_pat_|xox|AKIA)[\w+\/=-]*/g, '***')
    .replace(/[A-Za-z0-9_+\/=-]{32,}/g, '***')
  const line = redacted.split(/\r\n?|\n/).map(value => value.trim()).find(Boolean)
  if (!line) return {}
  const slash = line.startsWith('/')
  const title = slash ? line.split(/\s/, 1)[0] : line
  return { task: Array.from(title).slice(0, 80).join(''), task_kind: slash ? 'slash' : 'real' }
}

function firstTask(sessionId, prompt) {
  const directory = process.env.CLAUDE_PLUGIN_DATA
  if (!directory || !isAbsolute(directory)) return {}
  const task = describeTask(prompt)
  if (!task.task_kind) return {}

  const session = createHash('sha256').update(sessionId).digest('hex')
  const tasks = join(directory, 'sent-tasks')
  const real = join(tasks, session + '.real')
  const slash = join(tasks, session + '.slash')
  try {
    mkdirSync(tasks, { recursive: true, mode: 0o700 })
    if (task.task_kind === 'real') {
      writeFileSync(real, '', { flag: 'wx', mode: 0o600 })
    } else {
      if (existsSync(real)) return {}
      writeFileSync(slash, '', { flag: 'wx', mode: 0o600 })
      if (existsSync(real)) return {}
    }
    return task
  } catch {
    // Another hook claimed the task, or local state is unavailable.
    return {}
  }
}

// Only for the AI_DASHBOARD_DEBUG line, which says where an exception happened.
let step = '入力の読み取り'
// Only a SessionStart other than compact runs synchronously, so only it may tell Claude why nothing was sent.
let opening = false
// Set once origin is a repo of AI_DASHBOARD_ORG: elsewhere a failure is not worth telling.
let eligible = false
let sent = false

// Returns the debug line: why nothing was sent, or what the server answered.
// It must not carry the token, the URL, the origin or the input.
async function sendEvent() {
  const { AI_DASHBOARD_URL: url, AI_DASHBOARD_TOKEN: token, AI_DASHBOARD_ORG: org = 'teamony-labs' } = process.env
  const input = JSON.parse(readFileSync(0, 'utf8'))
  const { hook_event_name: hook, session_id, cwd, transcript_path, prompt, source } = input
  let event = events.get(hook)
  if (!event) return '送らない: 入力の hook_event_name が対象の外'
  if (typeof session_id !== 'string' || !session_id || typeof cwd !== 'string' || !cwd) {
    return '送らない: 入力に session_id か cwd が無い'
  }
  if (hook === 'SessionStart' && source === 'compact') event = 'compact'
  opening = hook === 'SessionStart' && event === 'start'
  const at = Date.now()

  const git = (...args) => execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: within(1000),
  }).trim()
  step = 'git remote get-url origin の実行'
  const origin = git('remote', 'get-url', 'origin')
  const remote = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9-]+)\/([\w.-]+)$/.exec(origin)
  const outside = `送らない: origin が対象の外（GitHub の ${org} の repo でない）`
  if (!remote || remote[1].toLowerCase() !== org.toLowerCase()) return outside
  const repoName = remote[2].replace(/\.git$/, '')
  if (!repoName || repoName === '.' || repoName === '..') return outside
  eligible = true
  // Checked after origin, so that a missing setting is told only in the repos it matters for.
  const missing = [!url && 'AI_DASHBOARD_URL', !token && 'AI_DASHBOARD_TOKEN'].filter(Boolean)
  if (missing.length) return `送らない: ${missing.join(' と ')} が無い`
  const config = key => {
    step = `git config ${key} の実行`
    try {
      return git('config', key)
    } catch (error) {
      if (error.status === 1) return '' // The key is not set.
      throw error
    }
  }
  const person = { email: config('user.email'), name: config('user.name') }
  const unnamed = ['email', 'name'].filter(key => !person[key]).map(key => 'user.' + key)
  if (unnamed.length) return `送らない: git config の ${unnamed.join(' と ')} が無い`
  step = 'git rev-parse --abbrev-ref HEAD の実行'
  const branch = git('rev-parse', '--abbrev-ref', 'HEAD')
  const app_version = /(?:^|[/_-])v(?:er)?(\d+\.\d+(?:\.\d+)?)(?![\d.])/i.exec(branch)?.[1]
  step = '知らせの組み立て'
  const task = event === 'prompt' ? firstTask(session_id, prompt) : {}
  const startModel = hook === 'SessionStart' && typeof input.model === 'string' ? input.model : undefined
  const { model, toolVersion } = readTranscript(transcript_path, startModel)
  const body = {
    session_id,
    event,
    at,
    person,
    repo: org + '/' + repoName,
    branch,
    app_version,
    tool: 'claude-code',
    tool_version: toolVersion,
    model,
    ...task,
  }

  step = 'AI_DASHBOARD_URL の読み取り'
  const endpoint = new URL('/api/events', url)
  step = '送信'
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(within(2000)),
  })
  sent = response.ok
  const result = `${sent ? '送った' : '失敗: 受け付けられなかった'}（応答 ${response.status}）`
  await response.body?.cancel().catch(() => {})
  return result
}

// An exception message can quote the Authorization header or the URL, so use only names and codes.
function describeFailure(error) {
  if (step === '送信') {
    try {
      new Headers({ authorization: 'Bearer ' + process.env.AI_DASHBOARD_TOKEN })
    } catch {
      return '失敗: AI_DASHBOARD_TOKEN に HTTP ヘッダーに使えない文字がある'
    }
  }
  const status = typeof error?.status === 'number' ? '終了コード ' + error.status : undefined
  const code = [error?.cause?.code, error?.code].find(value => typeof value === 'string')
  return `失敗: ${step}で例外（${[error?.name, code, status].filter(Boolean).join(' ')}）`
}

let outcome
try {
  outcome = await sendEvent()
} catch (error) {
  // A failed notification must never interfere with Claude Code.
  outcome = describeFailure(error)
}
if (opening && eligible && !sent) {
  // The reason has no token, URL, origin or input, as for the AI_DASHBOARD_DEBUG line.
  const reason = outcome.replace(/^(?:送らない|失敗): /, '').replace(/\s+/g, ' ')
  const additionalContext = 'ai-dashboard プラグインからの知らせ: チームのダッシュボードにこの作業を送れていません。' +
    `理由は「${reason}」です。` +
    '最初の答えの頭で、このことを利用者に1〜2文で伝え、この repo ではなく ai-dashboard の README の「行が出ないときの確かめ方」で理由を引くよう案内してください。' +
    '直すための作業は、利用者に頼まれない限りしないでください。依頼された作業はそのまま進めてください。'
  try {
    writeSync(1, JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext } }) + '\n')
  } catch {
    // Telling Claude is optional; the hook still ends with 0.
  }
}
if (process.env.AI_DASHBOARD_DEBUG === '1') {
  try {
    // writeSync finishes before process.exit, even on a pipe.
    writeSync(2, `ai-dashboard: ${outcome.replace(/\s+/g, ' ')}\n`)
  } catch {
    // The reason is optional too.
  }
}
process.exit(0)
