// The body of POST /api/events. See docs/team-ai-dashboard.md, decision 8.

export const EVENT_KINDS = ['start', 'compact', 'prompt', 'stop', 'end'] as const
export type EventKind = (typeof EVENT_KINDS)[number]

export type TaskKind = 'real' | 'slash'

/** Code points. See docs/team-ai-dashboard.md, decision 3. */
export const TASK_MAX = 80

export type IngestEvent = {
  session_id: string
  event: EventKind
  /** The member's clock, in ms. */
  at: number
  /** `owner/repo` */
  repo: string
  person_email?: string
  person_name?: string
  branch?: string
  app_version?: string
  tool?: string
  tool_version?: string
  model?: string
  /** Only on `prompt`, only together with `task_kind`, at most 80 code points. */
  task?: string
  task_kind?: TaskKind
}

export type ParseResult = { ok: true; event: IngestEvent } | { ok: false; error: string }

const REPO = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

// A missing or null field means "the hook did not know it"; anything else must be a string.
const optionalString = (o: Record<string, unknown>, key: string): string | undefined | Error => {
  const v = o[key]
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'string') return new Error(`${key} must be a string`)
  return v
}

export function parseEvent(body: unknown, org: string): ParseResult {
  if (!isObject(body)) return { ok: false, error: 'body must be a JSON object' }

  const { session_id, event, at, repo } = body
  if (typeof session_id !== 'string' || session_id === '') {
    return { ok: false, error: 'session_id must be a non-empty string' }
  }
  if (typeof event !== 'string' || !(EVENT_KINDS as readonly string[]).includes(event)) {
    return { ok: false, error: `event must be one of ${EVENT_KINDS.join(', ')}` }
  }
  if (typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0) {
    return { ok: false, error: 'at must be a non-negative integer (ms)' }
  }
  if (typeof repo !== 'string') return { ok: false, error: 'repo must be a string' }
  const m = REPO.exec(repo)
  if (!m) return { ok: false, error: 'repo must look like owner/repo' }
  // GitHub owner names are case-insensitive.
  if (m[1].toLowerCase() !== org.toLowerCase()) {
    return { ok: false, error: `repo must belong to ${org}` }
  }

  const out: IngestEvent = { session_id, event: event as EventKind, at, repo }

  if (body.person !== undefined && body.person !== null) {
    if (!isObject(body.person)) return { ok: false, error: 'person must be an object' }
    const email = optionalString(body.person, 'email')
    if (email instanceof Error) return { ok: false, error: `person.${email.message}` }
    const name = optionalString(body.person, 'name')
    if (name instanceof Error) return { ok: false, error: `person.${name.message}` }
    out.person_email = email
    out.person_name = name
  }

  for (const key of ['branch', 'app_version', 'tool', 'tool_version', 'model'] as const) {
    const v = optionalString(body, key)
    if (v instanceof Error) return { ok: false, error: v.message }
    out[key] = v
  }

  const task = optionalString(body, 'task')
  if (task instanceof Error) return { ok: false, error: task.message }
  const taskKind = body.task_kind ?? undefined
  if (taskKind !== undefined && taskKind !== 'real' && taskKind !== 'slash') {
    return { ok: false, error: 'task_kind must be real or slash' }
  }
  if ((task === undefined) !== (taskKind === undefined)) {
    return { ok: false, error: 'task and task_kind come together' }
  }
  if (task !== undefined && event !== 'prompt') {
    return { ok: false, error: 'task is only sent with prompt' }
  }
  // Decision 3: the hook sends at most 80 code points; refuse anything longer
  // rather than keep more of the member's request than the spec allows.
  if (task !== undefined && Array.from(task).length > TASK_MAX) {
    return { ok: false, error: `task must be at most ${TASK_MAX} characters` }
  }
  out.task = task
  out.task_kind = taskKind

  return { ok: true, event: out }
}
