# セットアップの詳細

Discord アプリケーションの設定、受信用 X アカウントの登録、ローカルでの起動の詳細をまとめる。
全体の流れは [README の「はじめかた」](../README.md#はじめかた) を参照する。

## Discord アプリケーション

Discord Developer Portal でアプリケーションを作り、次のとおり設定する。
本番用と開発用でアプリケーションを分けると、Token と Slash Command の登録先が混ざらない。

| 項目 | 値 |
| ---- | -- |
| General Information → App Icon | `assets/icon.png` (開発用は `assets/icon-dev.png`) |
| Bot → Banner | `assets/banner.png` (開発用は `assets/banner-dev.png`) |
| Bot → Privileged Gateway Intents | すべて無効 (使うのは `Guilds` intent だけ) |
| Bot → Public Bot | 無効 (自分のサーバーだけで使う場合) |
| Installation → Install Contexts | Guild Install のみ |
| Installation → Install Link | Public Bot を有効にする場合は Discord Provided Link、無効にする場合は None |
| Installation → Default Install Settings → Scopes (Discord Provided Link の場合) | `bot`, `applications.commands` |
| Installation → Default Install Settings → Permissions (Discord Provided Link の場合) | View Channels, Send Messages, Send Messages in Threads, Embed Links, Read Message History |

`DISCORD_APPLICATION_ID` は General Information の Application ID、`DISCORD_TOKEN` は Bot ページの Reset Token で発行した値である。

上の 5 つの権限を合計した permissions 整数は `274877991936` である。
Embed Links が無いと、送った投稿 URL のプレビューが展開されない。
Read Message History は、送信後の埋め込みを確認して表示されなかった場合に修復するために要る。
Default Install Settings はこれから招待するサーバーにだけ効くので、導入済みのサーバーでは Bot のロールに Read Message History を付けるか、招待し直す。
付いていないチャンネルでは修復を行わない。
Send Messages in Threads は、投稿先に選んだスレッドへ送るために要る。
スレッドの中では Send Messages は効かないので、スレッドだけに送るなら、親チャンネルの Send Messages は要らない。
`/watch add` は、投稿先がスレッドなら View Channel と Send Messages in Threads を、ほかのチャンネルなら View Channel と Send Messages を確認し、足りなければ登録しない。
非公開のスレッドを投稿先にするときは、Bot をそのスレッドに参加させる。
`/watch add` は、参加しているかまでは確認しない。

### サーバーへの招待

Public Bot を有効にした場合は、Installation ページの Install Link を使う。
Public Bot を無効にする場合は、先に Install Link を None にし、アプリケーションの所有者が次の URL を開いて招待する。
この URL が、上の表の Scopes と Permissions と同じ内容を指定する。
`<Application ID>` は `DISCORD_APPLICATION_ID` の値に替える。

```text
https://discord.com/oauth2/authorize?client_id=<Application ID>&scope=bot+applications.commands&permissions=274877991936
```

Slash Command は Bot の起動時にグローバル登録され、初回は Discord 側への反映に最大 1 時間かかることがある。

## ローカル環境の秘密情報

`env:set` は値を非表示入力で受け取り、`.env.local` に権限 0600 で書く。
`.env.local` は git 管理外で、`.env` より優先して読まれる。

```bash
bun run cli env:set DISCORD_TOKEN
bun run cli env:set DISCORD_APPLICATION_ID
bun run cli env:set ADMIN_API_SECRET
```

## 受信用 X アカウント

受信アカウントは監視対象をフォローして通知を受け取る専用のアカウントで、X の利用規約上のリスクを負うため捨てアカウントを使う。

ブラウザで受信アカウントにログインし、開発者ツールの Cookies (`https://x.com`) から次の 2 つの値を控える。
ログアウトすると両方とも失効するので、そのブラウザではログアウトしない。

| Cookie | 形 |
| ------ | -- |
| `auth_token` | 40 桁の 16 進 |
| `ct0` | 160 桁前後の 16 進 |

登録はコマンド引数ではなく、実行後の非表示入力で行う。
ラベルは英小文字、数字、ハイフンで 32 文字以内である。

```bash
bun run cli receiver:add <label>
```

端末が無い環境では環境変数 `X_AUTH_TOKEN` と `X_CT0` から読む。

```bash
X_AUTH_TOKEN='<値>' X_CT0='<値>' bun run cli receiver:add <label> < /dev/null
```

Bot は 1 分ごとに受信アカウントの一覧を読み直し、新しいアカウントには AutoPush の購読を作成して X に登録する。
購読情報と Web Push の秘密鍵は SQLite に保存する。
追加、削除、認証情報の更新のいずれにも再起動は要らない。認証情報は指紋の変化を見て、その受信アカウントの処理だけを張り直す。反映は次回以降の同期で行われ、進行中の X への要求が終わるのを待つぶん遅れることがある。

```bash
bun run cli receiver:list
bun run cli receiver:update <label>
bun run cli receiver:disable <label>
bun run cli receiver:enable <label>
bun run cli receiver:remove <label>
bun run cli watch:list
```

複数登録すると全アカウントがすべての監視対象をフォローし、どれか 1 つが通知を落としても他が補う。
Discord への送信は経路と投稿の組で重複排除するため、複数アカウントが同じ通知を受けても 1 回しか送らない。
本番とローカルで同じ受信アカウントを使っても、購読は別々に作られるので競合しない。

## 動作の確認

`/health` が 200 を返し、本文の `receivers[].autopushConnected` がすべて `true` なら受信中である。
ログには次の順で出る。

```text
Starting receiver
AutoPush subscription created
Web Push subscription registered with X
AutoPush connected
```

`Receiver provisioning failed` が繰り返し出る場合は Cookie の値が違うか失効している。
`bun run cli receiver:update <label>` で入れ直す。再起動は要らない。
コンテナの中では `bun run cli` が動かないので、`bun run src/cli.ts receiver:update <label>` を使う ([deployment.md](deployment.md#3-受信アカウントの登録))。
