# ai-dashboard

チームの3人が、いま AI と進めている作業を1画面で見るダッシュボード。仕様は `docs/team-ai-dashboard.md` にある。

## 開発

```sh
pnpm install
pnpm dev    # 手元で Worker を動かす
pnpm test   # Worker を miniflare の D1 で確かめる
```

手元で `pnpm dev` を開くときは、`pnpm wrangler d1 migrations apply ai-dashboard --local` で表を作り、`.dev.vars` に `VIEW_PASSWORD` と `INGEST_TOKEN` を置く。

## Worker

Worker は Hono で書き、Cloudflare Workers に置く。手元の Claude Code のフックが送る知らせを `POST /api/events` で受け、作業1件を D1 の `sessions` の1行に合わせる。

| 道 | 守り | すること |
|---|---|---|
| `POST /api/events` | `Authorization: Bearer <INGEST_TOKEN>` | 知らせ1件を行に合わせる。トークンが無いか違えば 401。体の形が違うか、`repo` が `AI_DASHBOARD_ORG` の repo でなければ 400。`at` が Worker の時刻で12時間以上古ければ 422 で、行は作らない |
| `GET /` | Basic 認証。パスワードは `VIEW_PASSWORD`、ユーザ名は何でもよい | 12時間以内に動いた作業の表を返す。30秒ごとに `/?auto=1` へ読み直す。ページの下に、直近7日に送ってきた人の数と、直近7日でページが開かれた日の数を出す |
| `GET /api/sessions` | `GET /` と同じ | 12時間以内に動いた行を、動いている、入力待ち、終了の順、次に最後に動いた時刻の新しい順で返す |
| cron（毎時17分） | — | 12時間より長く動いていない行と、30日より古い使われ方の数を消す |

パスワードが無いか違えば 401 を返す。`VIEW_PASSWORD` を置くまで、`GET /` と `GET /api/sessions` は 500 を返して何も見せない。

行の合わせ方は `src/sessions.ts` にある。状態は手元の時刻 `at` で一番新しい知らせで決め、鮮度は Worker の時刻 `seen_at` で決める。規則は仕様の決めたこと 9 に書いてある。

### 置き方

D1 の作成、秘密の設定、deploy は、Cloudflare のチームのアカウントに入れる人が手で打つ。

1. D1 を作る。

   ```sh
   pnpm wrangler login
   pnpm wrangler d1 create ai-dashboard
   ```

   出てきた `database_id` を `wrangler.jsonc` の `d1_databases` に足し、PR にする。この ID は秘密ではない。

2. 表を作る。

   ```sh
   pnpm wrangler d1 migrations apply ai-dashboard --remote
   ```

   `migrations/` に migration が増えたときも、deploy の前に同じコマンドを打つ。

3. deploy する。

   ```sh
   pnpm run deploy
   ```

4. 送る側の共有トークンを秘密に置く。

   ```sh
   openssl rand -hex 32   # トークンを作る
   pnpm wrangler secret put INGEST_TOKEN
   ```

   トークンを置くまで、`POST /api/events` は 500 を返して何も受けない。同じトークンを各自の手元の設定に置く。

5. 見る側の共有パスワードを秘密に置き、チームに伝える。

   ```sh
   pnpm wrangler secret put VIEW_PASSWORD
   ```

組織を替えるときは、`wrangler.jsonc` の `vars` の `AI_DASHBOARD_ORG` を書き換える。

## Claude Code プラグインの入れ方

フックを実行するには、Claude Code から Node.js 18 以上と Git を使えるようにしてください。
GitHub CLI で認証済みの場合は、次のコマンドで Git がその資格情報を使えるようにします。

```sh
gh auth setup-git
```

Claude Code で次のコマンドを実行します。

```text
/plugin marketplace add teamony-labs/ai-dashboard
/plugin install ai-dashboard@teamony-labs
```

`/plugin` の Marketplaces で `teamony-labs` の自動更新を有効にします。

`~/.claude/settings.json` の `env` に、共有されたダッシュボードのベース URL と
送信用トークンを追加します。下の値は設定例です。

```json
{
  "env": {
    "AI_DASHBOARD_URL": "https://dashboard.example.invalid",
    "AI_DASHBOARD_TOKEN": "<共有された送信用トークン>"
  }
}
```

Claude Code を開き直すと、`origin` が GitHub の `teamony-labs` を指す作業でフックが動きます。
送信者には対象リポジトリの `git config user.email` と `git config user.name` が使われます。
