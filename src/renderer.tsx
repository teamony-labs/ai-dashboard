import { jsxRenderer } from 'hono/jsx-renderer'
import { Link } from 'vite-ssr-components/hono'

// The page reloads itself every 30 seconds without any script (decision 11), so it
// does not load Vite's client either.
// `auto=1` marks the reload, so it is not counted as an opened day (decision 14).
export const renderer = jsxRenderer(({ children }) => {
  return (
    <html lang="ja">
      <head>
        <meta charset="utf-8" />
        <meta http-equiv="refresh" content="30; url=/?auto=1" />
        <title>チームの AI 作業</title>
        <Link href="/src/style.css" rel="stylesheet" />
      </head>
      <body>{children}</body>
    </html>
  )
})
