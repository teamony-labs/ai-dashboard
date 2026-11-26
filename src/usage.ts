// The two numbers at the bottom of the page. See docs/team-ai-dashboard.md, decision 14.

const DAY_MS = 24 * 60 * 60 * 1000
// The team is in Japan, so a day starts at 00:00 Japan time.
const JST_MS = 9 * 60 * 60 * 1000

/** The Japan-time date of server time `now` (ms), as YYYY-MM-DD. */
export const dayOf = (now: number) => new Date(now + JST_MS).toISOString().slice(0, 10)

/** Usage rows are kept for this many days, today included. */
export const KEEP_DAYS = 30

/** The statement that counts the member who sent an accepted event today. */
export function recordSender(db: D1Database, email: string, now: number): D1PreparedStatement {
  return db
    .prepare('INSERT OR IGNORE INTO daily_senders (day, email) VALUES (?1, ?2)')
    .bind(dayOf(now), email.toLowerCase())
}

/** Counts today as a day the page was opened. */
export async function recordView(db: D1Database, now: number) {
  await db.prepare('INSERT OR IGNORE INTO daily_views (day) VALUES (?1)').bind(dayOf(now)).run()
}

export type Usage = { senders: number; viewDays: number }

/** The last 7 days, today included. */
export async function usage(db: D1Database, now: number): Promise<Usage> {
  const since = dayOf(now - 6 * DAY_MS)
  const [s, v] = await db.batch<{ n: number }>([
    db.prepare('SELECT COUNT(DISTINCT email) AS n FROM daily_senders WHERE day >= ?1').bind(since),
    db.prepare('SELECT COUNT(*) AS n FROM daily_views WHERE day >= ?1').bind(since),
  ])
  return { senders: s.results[0].n, viewDays: v.results[0].n }
}

/** Deletes usage rows older than 30 days. Run by the hourly cron. */
export async function deleteOldUsage(db: D1Database, now: number) {
  const before = dayOf(now - (KEEP_DAYS - 1) * DAY_MS)
  await db.batch([
    db.prepare('DELETE FROM daily_senders WHERE day < ?1').bind(before),
    db.prepare('DELETE FROM daily_views WHERE day < ?1').bind(before),
  ])
}
