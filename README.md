```txt
npm install
npm run dev
```

```txt
npm run deploy
```

[For generating/synchronizing types based on your Worker configuration run](https://developers.cloudflare.com/workers/wrangler/commands/#types):

```txt
npm run cf-typegen
```

Pass the `CloudflareBindings` as generics when instantiation `Hono`:

```ts
// src/index.ts
const app = new Hono<{ Bindings: CloudflareBindings }>()
```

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
