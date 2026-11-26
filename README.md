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

### 行が出ないときの確かめ方

Claude Code を開いたあとの最初の答えで Claude が ai-dashboard プラグインからの知らせを伝えたら、その理由を下の表で引きます。

開いたとき以外のフックは、失敗しても Claude Code の作業を止めないように何も出しません。
`AI_DASHBOARD_DEBUG=1` を付けて手で動かすと、理由を標準エラーに1行出します。

`settings.json` の `env` の値も確かめるため、`teamony-labs` の repo で Claude Code を開き、
次の行を先頭の `!` ごと入力します。ふつうの端末には `settings.json` の `env` が届きません。

```text
! echo "{\"hook_event_name\":\"SessionEnd\",\"session_id\":\"manual-check\",\"cwd\":\"$PWD\"}" | AI_DASHBOARD_DEBUG=1 node ~/.claude/plugins/marketplaces/teamony-labs/plugin/send-event.mjs
```

このコマンドは本物の知らせを送ります。届くと、一覧に状態が「終了」の行が出ます。この行は12時間で一覧から消えます。

出る行は `ai-dashboard: ` で始まります。

| 出る行 | 確かめること |
|---|---|
| `送った（応答 200）` | 送信はできています。一覧のページを開いた先が `AI_DASHBOARD_URL` と同じか確かめます |
| `送らない: AI_DASHBOARD_URL が無い`（`AI_DASHBOARD_TOKEN` も同じ） | 名前の出た値を `settings.json` の `env` に足し、Claude Code を開き直します |
| `送らない: origin が対象の外…` | `git remote get-url origin` が GitHub の `teamony-labs` の repo を指すか確かめます |
| `送らない: git config の user.name が無い`（`user.email` も同じ） | 名前の出た値を `git config` で設定します |
| `送らない: 入力の…` `送らない: 入力に…` `失敗: 入力の読み取りで例外…` | 上のコマンドを1行のまま入力したか確かめます |
| `失敗: git … の実行で例外…` | かっこの中が `ENOENT` なら Git が見つかりません。`ETIMEDOUT` なら Git が1秒で返っていません。終了コードが出たときは、同じ `git` のコマンドをその repo で打って確かめます |
| `失敗: AI_DASHBOARD_TOKEN に HTTP ヘッダーに使えない文字がある` | 設定例の文が残っていないか、改行が混ざっていないかを確かめ、共有されたトークンに置き換えます |
| `失敗: AI_DASHBOARD_URL の読み取りで例外…` | `https://` で始まる URL か確かめます |
| `失敗: 送信で例外…` | `TimeoutError` は2秒で応答がありません。`ENOTFOUND` はホスト名が見つかりません。`ECONNREFUSED` は接続を断られました。どれでもなければ、`AI_DASHBOARD_URL` が `https://` で始まり、ユーザ名やパスワードを含まず、別の URL へ転送しないか確かめます |
| `失敗: 受け付けられなかった（応答 401）` | トークンが違います |
| `失敗: 受け付けられなかった（応答 400）` | Worker が知らせの形か repo を断りました。Worker の `AI_DASHBOARD_ORG` と手元の repo の持ち主を確かめます |
| `失敗: 受け付けられなかった（応答 422）` | 手元の時計が12時間以上遅れていないか確かめます |
| `失敗: 受け付けられなかった（応答 500）` | Worker 側の失敗です。Worker を置いた人に、秘密の `INGEST_TOKEN` と Worker のログを確かめてもらいます |

何も出ずに終わるときは、プラグインが古いか、`AI_DASHBOARD_DEBUG=1` が付いていません。`/plugin` でプラグインを更新します。
`node` がファイルを見つけられないときは、プラグインの入れ方の `/plugin marketplace add` が済んでいるか確かめます。
