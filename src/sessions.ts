// How one event moves one session row. See docs/team-ai-dashboard.md, decision 9.
//
// Hooks send each event from a separate process, so events arrive out of order
// or not at all. The row therefore follows the newest event by the member's
// clock (`at`), not the last one to arrive, and freshness follows the Worker's
// clock (`seen_at`).

import type { EventKind, IngestEvent, TaskKind } from './events'

/** Rows the Worker has not moved for longer than this are hidden and then deleted. */
export const FRESH_MS = 12 * 60 * 60 * 1000

export type SessionState = 'working' | 'waiting' | 'ended'

// Inside one millisecond: start < prompt < stop < end. `compact` (auto summary)
// is 0 and never moves the state or the order.
const RANK: Record<EventKind, number> = { compact: 0, start: 1, prompt: 2, stop: 3, end: 4 }

const STATE: Record<Exclude<EventKind, 'compact'>, SessionState> = {
  start: 'waiting',
  prompt: 'working',
  stop: 'waiting',
  end: 'ended',
}

// One statement, so two events for the same session cannot interleave between
// a read and a write. Every SET expression reads the row as it was before.
//
//  ?1 session_id  ?2 event  ?3 at  ?4 rank  ?5 state (NULL for compact)  ?6 now
//  ?7 person_email  ?8 person_name  ?9 repo  ?10 branch  ?11 app_version
//  ?12 tool  ?13 tool_version  ?14 model  ?15 task  ?16 task_kind
const NEWER = `(?2 <> 'compact' AND (?3 > sessions.last_at OR (?3 = sessions.last_at AND ?4 > sessions.last_rank)))`

// Real request: replaces a slash command, or an older-looking real request.
// Slash command: only while no real request has arrived.
const TAKES_TASK = `(
  (?16 = 'real' AND (sessions.task_kind IS NULL OR sessions.task_kind <> 'real' OR ?3 < sessions.task_at))
  OR (?16 = 'slash' AND (sessions.task_kind IS NULL OR (sessions.task_kind = 'slash' AND ?3 < sessions.task_at)))
)`

// Fill an empty field; replace it only from an event at least as new as any
// applied so far; keep it when the event does not carry it.
const field = (col: string, p: string) =>
  `${col} = CASE WHEN ${p} IS NULL THEN sessions.${col}
                 WHEN sessions.${col} IS NULL OR ?3 >= sessions.fields_at THEN ${p}
                 ELSE sessions.${col} END`

const UPSERT = `
INSERT INTO sessions (
  session_id, state, last_at, last_rank, seen_at, fields_at,
  repo, person_email, person_name, branch, app_version, tool, tool_version, model,
  task, task_kind, task_at
) VALUES (
  ?1,
  COALESCE(?5, 'working'),
  CASE WHEN ?2 = 'compact' THEN -1 ELSE ?3 END,
  ?4, ?6, ?3,
  ?9, ?7, ?8, ?10, ?11, ?12, ?13, ?14,
  ?15, ?16, CASE WHEN ?16 IS NULL THEN NULL ELSE ?3 END
)
ON CONFLICT (session_id) DO UPDATE SET
  state     = CASE WHEN ${NEWER} THEN ?5 ELSE sessions.state END,
  last_at   = CASE WHEN ${NEWER} THEN ?3 ELSE sessions.last_at END,
  last_rank = CASE WHEN ${NEWER} THEN ?4 ELSE sessions.last_rank END,
  seen_at   = CASE WHEN ?2 = 'compact' OR ${NEWER} THEN ?6 ELSE sessions.seen_at END,
  fields_at = MAX(sessions.fields_at, ?3),
  ${field('repo', '?9')},
  ${field('person_email', '?7')},
  ${field('person_name', '?8')},
  ${field('branch', '?10')},
  ${field('app_version', '?11')},
  ${field('tool', '?12')},
  ${field('tool_version', '?13')},
  ${field('model', '?14')},
  task      = CASE WHEN ${TAKES_TASK} THEN ?15 ELSE sessions.task END,
  task_kind = CASE WHEN ${TAKES_TASK} THEN ?16 ELSE sessions.task_kind END,
  task_at   = CASE WHEN ${TAKES_TASK} THEN ?3 ELSE sessions.task_at END
`

/**
 * The statement that applies one event at server time `now` (ms), or 'too_old'.
 * Callers may run it in a batch with other writes, so they commit together.
 */
export function prepareEvent(db: D1Database, e: IngestEvent, now: number): D1PreparedStatement | 'too_old' {
  // Refuse events whose own stamp is already 12 hours old by the Worker's clock,
  // so a late event cannot bring back a row the cron has deleted.
  if (e.at <= now - FRESH_MS) return 'too_old'
  const state = e.event === 'compact' ? null : STATE[e.event]
  const taskKind: TaskKind | null = e.task_kind ?? null
  return db
    .prepare(UPSERT)
    .bind(
      e.session_id,
      e.event,
      e.at,
      RANK[e.event],
      state,
      now,
      e.person_email ?? null,
      e.person_name ?? null,
      e.repo,
      e.branch ?? null,
      e.app_version ?? null,
      e.tool ?? null,
      e.tool_version ?? null,
      e.model ?? null,
      taskKind === null ? null : (e.task ?? null),
      taskKind,
    )
}

export type SessionView = {
  session_id: string
  state: SessionState
  person: { email: string | null; name: string | null }
  repo: string
  branch: string | null
  app_version: string | null
  tool: string | null
  tool_version: string | null
  model: string | null
  task: string | null
  task_kind: TaskKind | null
  /** Server time (ms) the Worker last moved the row. */
  seen_at: number
}

type Row = Omit<SessionView, 'person'> & { person_email: string | null; person_name: string | null }

/** Rows the Worker moved within the last 12 hours: working, waiting, ended, then newest first. */
export async function listSessions(db: D1Database, now: number): Promise<SessionView[]> {
  const { results } = await db
    .prepare(
      `SELECT session_id, state, person_email, person_name, repo, branch, app_version,
              tool, tool_version, model, task, task_kind, seen_at
         FROM sessions
        WHERE seen_at >= ?1
        ORDER BY CASE state WHEN 'working' THEN 0 WHEN 'waiting' THEN 1 ELSE 2 END,
                 seen_at DESC, session_id`,
    )
    .bind(now - FRESH_MS)
    .all<Row>()
  return results.map(({ person_email, person_name, ...r }) => ({
    ...r,
    person: { email: person_email, name: person_name },
  }))
}

/** Deletes rows the Worker has not moved for longer than 12 hours. Run by the hourly cron. */
export async function deleteStale(db: D1Database, now: number): Promise<number> {
  const res = await db.prepare('DELETE FROM sessions WHERE seen_at < ?1').bind(now - FRESH_MS).run()
  return res.meta.changes
}
