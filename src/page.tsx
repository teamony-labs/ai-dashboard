// The one page: a table of the sessions. See docs/team-ai-dashboard.md, decisions 1, 2, 11 and 14.

import type { SessionView } from './sessions'
import type { Usage } from './usage'

const MINUTE_MS = 60 * 1000
const HOUR_MS = 60 * MINUTE_MS

/** A working row the Worker has not moved for this long is shown as silent (decision 9). */
export const SILENT_MS = 60 * MINUTE_MS

export function stateLabel(s: Pick<SessionView, 'state' | 'seen_at'>, now: number): string {
  if (s.state === 'working') return now - s.seen_at >= SILENT_MS ? '動いている（60分 知らせなし）' : '動いている'
  if (s.state === 'waiting') return '入力待ち'
  return '終了'
}

/** `claude-opus-5-5` -> `Opus 5.5`. Any other shape stays the ID. */
export function modelLabel(model: string | null): string {
  if (!model) return '?'
  const m = /^claude-([a-z]+)-(\d+)-(\d+)$/.exec(model)
  if (!m) return model
  return `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}.${m[3]}`
}

export function toolLabel(tool: string | null, version: string | null): string {
  if (!tool) return '?'
  return `${tool === 'claude-code' ? 'Claude Code' : tool} ${version ?? '?'}`
}

/** `3分前`, `2時間前`. `seen_at` is the Worker's clock, so it is never ahead of `now`. */
export function ago(seenAt: number, now: number): string {
  const diff = Math.max(0, now - seenAt)
  if (diff < MINUTE_MS) return '1分以内'
  if (diff < HOUR_MS) return `${Math.floor(diff / MINUTE_MS)}分前`
  return `${Math.floor(diff / HOUR_MS)}時間前`
}

const person = (p: SessionView['person']) => p.name || p.email || '?'

export function SessionsPage({ sessions, usage, now }: { sessions: SessionView[]; usage: Usage; now: number }) {
  return (
    <main>
      <h1>チームの AI 作業</h1>
      <table>
        <thead>
          <tr>
            <th>人</th>
            <th>状態</th>
            <th>repo</th>
            <th>ブランチ</th>
            <th>アプリの版</th>
            <th>タスク</th>
            <th>道具とモデル</th>
            <th>最後に動いた</th>
          </tr>
        </thead>
        <tbody>
          {sessions.length === 0 ? (
            <tr>
              <td colspan={8}>12時間以内に動いた作業はありません</td>
            </tr>
          ) : (
            sessions.map((s) => (
              <tr class={`state-${s.state}`}>
                <td>{person(s.person)}</td>
                <td>{stateLabel(s, now)}</td>
                <td>{s.repo}</td>
                <td>{s.branch ?? '?'}</td>
                <td>{s.app_version ?? ''}</td>
                <td>{s.task ?? ''}</td>
                <td>
                  {toolLabel(s.tool, s.tool_version)} / {modelLabel(s.model)}
                </td>
                <td>{ago(s.seen_at, now)}</td>
              </tr>
            ))
          )}
        </tbody>
      </table>
      <footer>
        <p>直近7日に送ってきた人: {usage.senders}人</p>
        <p>直近7日でページが開かれた日: {usage.viewDays}日</p>
      </footer>
    </main>
  )
}
