<h1 align="center">
  <img src="assets/banner.png" alt="ratatoskr" width="680">
</h1>

<p align="center">
  X アカウントの投稿を Discord チャンネルへ届ける、自分のサーバーで動かす Bot。
</p>

<p align="center">
  <a href="https://github.com/AtefAndrus/ratatoskr/actions/workflows/ci.yml"><img src="https://github.com/AtefAndrus/ratatoskr/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="https://github.com/AtefAndrus/ratatoskr/releases/latest"><img src="https://img.shields.io/github/v/release/AtefAndrus/ratatoskr" alt="最新の Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/AtefAndrus/ratatoskr" alt="ライセンス"></a>
</p>

<p align="center">
  <a href="#特徴">特徴</a> ·
  <a href="#はじめかた">はじめかた</a> ·
  <a href="#コマンド">コマンド</a> ·
  <a href="#環境変数">環境変数</a> ·
  <a href="#ドキュメント">ドキュメント</a> ·
  <a href="#開発">開発</a>
</p>

ratatoskr は、指定した X アカウントの新しい投稿を見つけ、その URL を Discord のチャンネルへ送る。
X 公式 API は使わず、受信用に用意した X アカウントへ届く通知と、X の Web 版が使う内部 API から投稿を見つける。
名前は、北欧神話で世界樹ユグドラシルの梢と根の間を駆けて言葉を運ぶリスに由来する。

> [!WARNING]
> 受信用の X アカウントは、X の利用規約上のリスクを負う。
> ふだん使うアカウントではなく、専用の捨てアカウントを使う。

## 特徴

- **X 公式 API が不要**：API キーの代わりに、受信用の X アカウントでログインした Cookie を使う。
- **通知による受信**：X が Firefox 向けに送る Web Push 通知を直接受け取る。通知が届かない返信は、内部 API を定期的に取得して補う。
- **取得が途切れた間の投稿の補完**：Bot が止まっていた間や、X の障害などで取得が途切れていた間の投稿も、復帰した後にさかのぼって送る。さかのぼれる範囲は [docs/how-it-works.md](docs/how-it-works.md#制約) にある。
- **投稿先ごとの絞り込み**：通常投稿、引用、リポスト、返信のどれを送るかと、画像付きの投稿だけを送るかを、投稿先ごとに選べる。
- **投稿先の自由な組み合わせ**：1 つのアカウントを複数のチャンネルへ送ることも、複数のアカウントを 1 つのチャンネルへ集めることもできる。
- **埋め込みの整形**：投稿 URL のドメインを `fixupx.com` か `fixvx.com` に替えて、動画や複数の画像を Discord で見やすくできる。
- **受信アカウントの冗長化**：受信用の X アカウントを複数登録すると、1 つが通知を落としても他が補う。
- **コンテナ 1 つで動作**：データは SQLite に保存し、別のデータベースサーバーは要らない。

## 使用例

サーバーで次のコマンドを実行すると、`@example` の新しい投稿が、引用を兼ねない返信を除いて `#x-feed` に届くようになる。

```text
/watch add account:https://x.com/example channel:#x-feed replies:False
```

Bot は、登録した内容を、コマンドを実行したチャンネルに返す。

> **監視対象を追加しました**
>
> **Example Account ([@example](https://x.com/example))**
>
> - 投稿先: `#x-feed`
> - 送る種別: 通常投稿, 引用, リポスト
>
> 除外: 返信

以後、新しい投稿の URL が `#x-feed` に送られる。
Bot がそのチャンネルで `Embed Links` 権限を持っていれば、Discord は URL のプレビューを表示できる。

## はじめかた

### 用意するもの

- Discord の Bot の Token と Application ID。アプリケーションの設定値は [docs/setup.md](docs/setup.md#discord-アプリケーション) にある。
- 受信用の X アカウントと、その Cookie の `auth_token` と `ct0`。取り方は [docs/setup.md](docs/setup.md#受信用-x-アカウント) にある。

### Docker で動かす

公開しているイメージは `linux/amd64` 用である。

1. 環境変数を `ratatoskr.env` に書く。Token を含むので、git のリポジトリの外に置き、所有者だけが読めるようにする。

   ```bash
   DISCORD_TOKEN=<Bot Token>
   DISCORD_APPLICATION_ID=<Application ID>
   ```

2. 環境変数のファイルを置いたディレクトリで起動する。`<tag>` は [最新の Release](https://github.com/AtefAndrus/ratatoskr/releases/latest) のタグ (`v` で始まる) に替える。

   ```bash
   docker run -d --name ratatoskr --restart unless-stopped --stop-timeout 30 \
     --env-file ratatoskr.env \
     -v ratatoskr-data:/app/data \
     ghcr.io/atefandrus/ratatoskr:<tag>
   ```

3. `docker logs ratatoskr` に `HTTP server started` が出たら、受信用の X アカウントを登録する。Cookie の値は、実行した後に非表示で入力する。

   ```bash
   docker exec -it ratatoskr bun run src/cli.ts receiver:add main
   ```

4. Bot をサーバーに招待し (手順は [docs/setup.md](docs/setup.md#サーバーへの招待))、そのサーバーで `/watch add account:<X アカウント名>` を実行する。

イメージの digest による固定、Kubernetes での動かし方、更新と動作確認の手順は [docs/deployment.md](docs/deployment.md) にある。

### ソースから動かす

[mise](https://mise.jdx.dev/) が、このリポジトリで使うバージョンの Bun をインストールする。
シェルで mise を有効にしていない場合は、`bun` で始まるコマンドの前に `mise exec --` を付ける。

```bash
git clone https://github.com/AtefAndrus/ratatoskr.git
cd ratatoskr
mise install
mise run setup
bun run cli env:set DISCORD_TOKEN
bun run cli env:set DISCORD_APPLICATION_ID
bun run cli receiver:add main
bun dev
```

起動したら、Docker の場合と同じく、Bot をサーバーに招待して `/watch add` を実行する。

## コマンド

`Manage Server` 権限を持つメンバーが、サーバーの中で実行できる。

| コマンド | 説明 |
| -------- | ---- |
| `/watch add` | 監視対象の X アカウントと投稿先のチャンネルを登録する。登録済みの組では、指定した項目だけを更新する |
| `/watch remove` | 監視対象と投稿先の組を外す |
| `/watch list` | サーバーの監視対象、投稿先、投稿 URL のドメインを表示する |
| `/watch domain` | 投稿 URL のドメインを `x.com`、`fixupx.com`、`fixvx.com` から選ぶ |

オプションの一覧と、種別やメディアで絞り込むときの細かい動きは [docs/commands.md](docs/commands.md) にある。

## 環境変数

| 名前 | 必須 | 既定値 | 説明 |
| ---- | ---- | ------ | ---- |
| `DISCORD_TOKEN` | Yes | | Discord Bot Token |
| `DISCORD_APPLICATION_ID` | Yes | | Discord Application ID |
| `NODE_ENV` | No | `development` | 動作モード。Docker イメージでは `production` |
| `DATABASE_PATH` | No | `data/ratatoskr.db` | SQLite パス。空か空白だけの値では、Bot の起動も DB を開く CLI のコマンドも失敗する。Docker イメージでは `/app/data/ratatoskr.db` |
| `HEALTH_PORT` | No | `3000` | `/health` と `/admin/*` の HTTP ポート |
| `ADMIN_API_SECRET` | No | | 管理 API の HMAC 共通シークレット。未設定なら `/admin/*` は 503 |
| `ADMIN_ALERT_CHANNEL_ID` | No | | 受信アカウントの認証切れを知らせる Discord チャンネル ID。未設定なら通知しない |
| `INTERNAL_POLL_ENABLED` | No | `true` | 内部 GraphQL の定期的な取得を行うか。`false` では、返信と、取得が途切れた間の投稿を補わない |
| `RAW_RETENTION_DAYS` | No | `1` | 生応答本文を保持する日数 |
| `RETENTION_DAYS` | No | `30` | 成功した内部 GraphQL 観測を保持する日数 |
| `AUDIT_RETENTION_DAYS` | No | `120` | 失敗した観測、Web Push 通知、Discord の送信履歴、外部とのやり取りを保持する日数 |
| `X_WEB_BEARER_TOKEN` | No | 組み込み値 | X Web クライアントの公開 Bearer |

## ドキュメント

| 文書 | 内容 |
| ---- | ---- |
| [docs/setup.md](docs/setup.md) | Discord アプリケーションの設定、受信用 X アカウントの登録と管理 |
| [docs/commands.md](docs/commands.md) | `/watch` のオプションと絞り込みの動き |
| [docs/deployment.md](docs/deployment.md) | Docker と Kubernetes での運用、イメージの公開、トラブルシューティング |
| [docs/how-it-works.md](docs/how-it-works.md) | 投稿を見つけて送る仕組み、保存するデータ、制約 |
| [docs/verification.md](docs/verification.md) | 投稿が抜けない条件と二重に送らない条件、それを確認するモデル検査 |
| [docs/admin-api.md](docs/admin-api.md) | 稼働状態と保存したデータを読む管理 API |
| [CHANGELOG.md](CHANGELOG.md) | バージョンごとの変更 |

## 開発

不具合の報告と提案は [Issues](https://github.com/AtefAndrus/ratatoskr/issues) で受け付ける。
変更は `main` から切ったブランチで行い、Pull Request を作る。

```bash
bun run check        # format:check, lint, typecheck, test, lint:md をまとめて実行
bun run format       # oxfmt で整形
bun run lint:fix     # oxlint の自動修正
bun test             # テストだけを実行
```

コミットの前に、lefthook が `bun run check` と同じ検査を実行する。
VS Code では、`oxc.oxc-vscode` 拡張が `node_modules` の oxlint と oxfmt を見つけて使う。
コードの規約、設計の判断、リリースの手順は [AGENTS.md](AGENTS.md) にある。

## ライセンス

[MIT](LICENSE)
