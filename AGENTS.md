# ratatoskr

監視対象の X アカウントの投稿 URL を Discord チャンネルへ中継する Bot。
概要と環境変数は [README.md](README.md)、Discord アプリと受信アカウントの設定は [docs/setup.md](docs/setup.md)、デプロイは [docs/deployment.md](docs/deployment.md)、管理 API は [docs/admin-api.md](docs/admin-api.md) を参照する。

## Commands

```bash
mise run setup       # 依存の導入と .env の作成 (linked worktree では .ops のリンクも作る)
bun dev              # 開発起動 (.env / .env.local を読む)
bun run cli          # 受信用 X アカウント管理 CLI の使い方を表示
bun run cli admin /admin/metrics   # 管理 API を署名付きで叩く (ADMIN_API_SECRET と ADMIN_BASE_URL を読む)
bun run check        # format:check, lint, typecheck, test, lint:md をまとめて実行
bun run format       # oxfmt (Markdown は対象外。markdownlint-cli2 が format:md で整形する)
bun run lint:fix     # oxlint --type-aware --fix
bun test             # bun:test
bun run mutation     # 変異テスト (「Mutation testing」の節。check と CI には含まれない)
bun run model:check  # formal/ の TLA+ モデルの検査と、コードとの照合 (Java 11 以降が要る。check には含まれない)。引数に Delivery か Backlog を渡すと、そのモデルだけ
```

- 起動には `DISCORD_TOKEN` と `DISCORD_APPLICATION_ID` が要る。受信用 X アカウントは `bun run cli receiver:add <label>` で SQLite に入れる。
- 実 API に触る動作確認は、受信アカウントの Cookie と Discord Token を環境変数で渡して `bun dev` を短時間動かし、`/health` と `/admin/*` で観測する。
- 稼働中の Bot を調べるときは `bun run cli admin` を使う。どのエンドポイントがどの問いに答えるかは [docs/admin-api.md](docs/admin-api.md) の「よくある調査」にある。投稿が届かない、遅れたといった報告を調べる手順は `production-investigation` skill (`.agents/skills/production-investigation/SKILL.md`) にある。

## Conventions that differ from defaults

- oxlint は `typeAware` で動かす。`no-await-in-loop` と `no-unsafe-type-assertion` は意図的に無効化している (再接続ループの逐次 await と `bun:sqlite` 行の型付けのため)。有効に戻さない。
- ファイル名は camelCase (`receiverSupervisor.ts`)。PoC 由来の kebab-case は使わない。
- 外部 JSON は `unknown` で受けて型ガードで絞る。`any` を使わない。
- コードコメントは「なぜそうしないか」だけを書く。
- 秘密情報 (X の Cookie、Discord Token、Web Push 秘密鍵) をログ、コマンド引数、テスト fixture、Issue や PR に書かない。CLI は非表示入力で受け取る。

## Architecture notes (コードから読み取りにくい判断)

- Discord への送信は、`delivery_queue` の `(route_id, post_id)` の一意制約と、行を足すときに見る `delivery_claims` の `(route_id, dedupe_key)` の一意制約で重複排除する。Web Push と内部 GraphQL が同じ投稿を検出しても 1 回しか送らない根拠はこの 2 つの表だけなので、どちらも保持期間で消さない。
- Web Push と内部 GraphQL は投稿先単位の `delivery_queue` へ保存してから Discord へ送る。送信失敗は再試行し、送信の結果を保存できなければプロセス内に持って保存し直す。結果を保存する前にプロセスが止まると、Discord が受理したか分からないので、欠落を避けて再送する。
- `sending` の行は、結果を保存できるまで、送信したプロセスが `updated_at` を更新し続け、更新が 2 分より長く途絶えた行だけを再試行の周回で回収する。起動時にすべて回収しないのは、同じ DB を開いた別のプロセスが送信している行を二重に送りうるためである。
- FxEmbed 系 (`fixupx.com` / `fixvx.com`) の URL は、送信後に埋め込みが空ならメッセージの `SUPPRESS_EMBEDS` を付け外しして Discord に再取得させる。修復は配信済み状態と重複排除の記録を変えない。
- 埋め込み修復の予定はプロセス内だけに保持する。強制終了時に抑止フラグが残る危険を受け入れ、通常の停止では付け外し中の解除 PATCH を完了させる。
- `watch_targets` を作り直す移行は、トランザクションの外で外部キーを無効にしてから行う。有効なまま `DROP TABLE` すると、`ON DELETE CASCADE` で投稿先や履歴まで消える。
- 投稿先の `routes.created_at` より前の投稿はその投稿先へ送らない。既存 DB の補完は、投稿先作成後に成功した最初の観測時刻より前へ広げない。
- 監視対象は X のユーザー ID か行の番号で区別し、`watch_targets.handle` では区別しない。ユーザー名は別のアカウントに移りうるので、`handle` は最後に確認した値で、同じ値の行がありうる。定期の取得の応答にある本人の投稿から更新し、X 側の設定では、変更の前に応答のユーザー ID を照合する。
- 受信用 X アカウントは全員がすべての監視対象をフォローする冗長構成。`/watch add` は最初に成功した 1 アカウントで X 側を設定し、残りは `ReceiverSupervisor` の 10 分周期の照合で揃える。
- フォローは全員でも、内部 GraphQL のポーリングは分担する。全員が全対象を引くと配信は重複排除で 1 回に落ちるのに X への要求だけが台数倍になるため。`pollAssignment.ts` が対象 ID を起点に 2 台へ割り当てる。1 台が落ちても対象が無人にならない冗長度で、受信 2 台以下では全員が全対象を持つ。認証切れの通知と同じ連続 3 回の拒否で、残りの受信はその受信を母集団から外して分け直し、担当を重ねて持つ。どの受信も全員を母集団にしたときの担当は減らさない。減らすと、切れた受信では残した対象が認証と関係のない失敗を返し続けたときに回復を検知できず、切れたり戻ったりするたびに外した対象の取得間隔の状態も捨てるため。
- Web Push の通知を監視対象に結び付けるとき、表示名とユーザー名だけでは 1 つに決まらないか、同じユーザー名の監視対象がほかにあれば、投稿者をユーザー ID で確認し、確認できなければ送らない。どちらの名前も別のアカウントが使いうるためで、送らなかった投稿は、内部 GraphQL の定期の取得が有効ならそれが拾う。すべての通知で確認しないのは、リポストの ID で投稿を引いた応答を実際に確認できておらず、期待と違うとすべてのリポストが定期の取得まで遅れるためである。
- 取得が途切れた間の投稿の補完は `backlog_progress` の Bottom カーソルをたどり、通常取得と交互に同じ `AdaptivePollScheduler` へ流す。始めるのは、起動後の最初の通常取得と、最新のページが前に取得した所まで届かなかった通常取得の後で、前に取得した所を既知境界にする。前に取得した所は、投稿をキューに入れるのと同じトランザクションで `backlog_progress.covered_until` に保存し、プロセス内の値は確定した後に進める。観測の表の最後の正常取得を使わないのは、観測の保存が先に確定するので、投入に失敗した投稿まで取得済みとみなすためである。途中の補完があれば、起動後の最初の最新ページが前に取得した所まで届いたときは前のカーソルから続け、届かないときと、動いている間にまた途切れたときは、境界を変えずに最新のページから補完し直す (そのページに Bottom カーソルが無ければ、次の通常取得で決め直す)。前のカーソルから続けるだけでは、途切れた間に 1 ページを超えて増えた投稿を、どの取得も読まない。届いたかは、固定投稿を除くエントリごとに、本人の最も新しい投稿の時刻で決める。X は会話モジュールをその時刻の位置に並べ、モジュールの中には古い投稿も載せるので、投稿ごとに見ると途切れを見落とし、モジュールを除くと、返信の会話だけが並ぶ監視対象で、通常取得のたびに補完し直して終わらない。固定投稿と会話モジュールを除く通常エントリが既知投稿へ 3 件以上重なる、Bottomカーソルが無い、カーソルが循環した、固定投稿以外の投稿枠が無い、固定投稿以外の投稿枠がすべて `not_before` より古い、または 1 回の補完で 400 ページ取得した場合に完了する。投稿枠の有無と古さが要るのは、履歴の末尾で X が固定投稿だけのページと毎回 1 ずつ値を変えた Bottom カーソルを返し続け、カーソルの一致では止まらないため (1 対象の補完が終わらずに空回りし続けたことがある)。投稿枠は本文ではなく entryId (`tweet-<id>`、`...-tweet-<id>`) で数え、時刻は ID の Snowflake から復元する。本文から数えると、削除済みや閲覧不可の投稿の表し方が変わるたびに枠を数え落とし、途切れた間の投稿を含むページで補完を止めるため。カーソル、おすすめユーザー、投稿枠を束ねるモジュール以外のエントリや命令が 1 つでもあれば、末尾とも古いとも決めない。400 ページの上限は、それでも X の応答の変化で終端を判定できなくなったときの歯止めで、実際の履歴をたどり切るのに要したページ数に余裕を持たせた値である。上限に達するとそれより先の投稿は補完しないが、補完が通常取得の枠を使い続けて新着の検知が遅れ続けるよりはよいと判断している。
- 複数受信アカウントが同じ対象を担当するときは `backlog_progress` の 1 分リースで補完要求を直列化する。取得失敗時はカーソルを進めず、停止理由を保存して別の受信アカウントからも再開できるようにする。
- 受信アカウントの追加・削除と認証情報の更新は `ReceiverSupervisor` が 1 分ごとに DB を読み直して反映する。認証情報は実行中のループが起動時の値を握るため、指紋の変化を見てそのループだけ張り直す。
- 認証切れは X が 401/403 を返し続けるだけでプロセスが止まらず、配信だけが静かに落ちる。連続 3 回の失敗で `ADMIN_ALERT_CHANNEL_ID` へ通知する。応答が返らなかった取得は成否のどちらにも数えない (瞬断で誤通知にも取り逃がしにもなるため)。
- 内部 GraphQL の query ID と feature 一覧は fa0311/TwitterInternalAPIDocument から 6 時間 TTL で取得し、取得失敗時は前回値を使い続ける。
- transaction ID の素材の pair 辞書 (fa0311/x-client-transaction-pair-dict) には、X が受け付けなくなった pair が混ざることがある。その pair を引いた要求だけが 404 になり (一度起きると辞書を取り直すまで、その pair を引いた要求が失敗し続ける)、ほかの pair は成功するので、404 を返された pair (転送先の 404 は除く) は辞書を取り直すまで、その操作 (通常取得と補完が使う UserTweetsAndReplies か、投稿照会の TweetResultByRestId) では全受信アカウントで選ばない。ある操作ですべての pair が 404 になったときは、原因は pair ではない (その操作の query ID の失効など) とみなし、その操作で外した pair を戻す。
- PoC 実測で GraphQL の生応答は 1 件 200KB あるため、AutoPush や外部とのやり取りも含めて生応答本文を `RAW_RETENTION_DAYS` で先に削除する。
- 成功した GraphQL 観測は `RETENTION_DAYS`、失敗した観測、Web Push のフレームと通知、送信履歴、外部とのやり取りは `AUDIT_RETENTION_DAYS` で整理する。
- `process_runs` は監査のためだけの記録なので、書き込みに失敗しても警告を出して中継を続ける。
- 保持期間の整理は、上限行数ごとの小さなトランザクションに分け、合間にイベントループへ処理を返す。`bun:sqlite` は同期で動くので、1 トランザクションで全行を処理すると、DB が大きくなったときに整理のたびにプロセス全体が長く止まり、起動直後の整理と重なったヘルスチェックが落ちる。本文の整理は時刻の索引を (時刻, id) の順にたどり、たどり終えた位置をプロセス内に持って、2 回目以降は新しく期限を過ぎた行だけを読む。位置を主キーの値だけで持たないのは、最大の id の行が消えると SQLite が id を使い回すためである。
- `delivery_queue` と `backlog_progress` は送信と補完再開に必要なので保持期限で消さない。送信済みキューと `delivery_claims` も重複排除の根拠として残す。
- 管理 API の DB 読み取りは、要求ごとに起動する読み取り専用の子プロセスで実行する。同期で動く `bun:sqlite` がメインプロセスのイベントループを止め、ヘルスチェックを遅らせるためである。Bun 1.4.2 の `Worker.terminate()` は実行中の SQLite クエリを止めないため、20 秒の期限で SIGKILL できる子プロセスを使う。メインプロセスあたり同時に 1 子プロセスだけ動かし、実行中の追加要求には `503` と `Retry-After: 5` を返す。
- `/health` は Discord 接続だけで判定する。AutoPush の再接続はプロセス内で完結し、コンテナ再起動では回復が早まらないため。

## Testing

- DB は `openDatabase(":memory:")`、HTTP は `fetchImplementation` 引数、Discord 送信は `DiscordPostSender` の偽実装で差し替える。DB、内部 GraphQL の取得結果、X のユーザー照会の応答、Web Push の鍵と暗号文の共通の組み立てが `tests/helpers/` にある。
- 実ネットワークに出るテストは書かない。
- 送信キューの状態の変え方 (`deliveryService.ts` と `deliveries.ts`) を変えるときは `formal/Delivery.tla`、補完の進め方 (`backlog.ts` と `internalPollCollector.ts`) を変えるときは `formal/Backlog.tla` も同じ変更に合わせて `bun run model:check` を通す。モデルの遷移を実際のコードで再生するので、状態の変わり方が食い違うと CI の `model-check` が落ちる。モデルが示す条件と、合わせ方は [docs/verification.md](docs/verification.md) にある。

## Mutation testing

`bun run mutation` は、コードをわざと壊し、テストが気付くかを `@mizchi/mutator` で調べる。
Node.js 24 以上が要る。

- 引数を省くと、origin/main との分岐点からの `src/` の変更だけを調べる。先に origin/main を fetch する。
- ファイル全体や一部は `bun run mutation src/services/deliveryService.ts:240-320 tests/deliveryResult.test.ts` のように指定する。行の範囲を省くとファイル全体になり、テストを省くと Mutator が関係するテストを選ぶ。テストを指定するときは、その行を確認するファイルをすべて挙げる。範囲に重なる変更は隣の行にも及びうるので、関数全体を指定する。
- Bun の runner は実験的である。全件は `tmp/mutation/mutation.json` にある。点数を見る前に、RuntimeError (runner の失敗) が無いことを確認する。読むのは Survived (テストが通った) と NoCoverage (どのテストも通らない) である。
- `JOBS` は同時に動かすセッション数である (既定は 6、worker は合計 8 まで)。混んでいるマシンでは、遅いだけのテストが「気付いた」や Timeout に数えられるので、数が怪しければ `JOBS` を減らして測り直す。
- 表示された変更を 1 つずつ読み、利用者、保存したデータ、外部への要求が影響を受けるものにだけテストを足す。ログの文、呼び出し側が必ず上書きする既定値、どちらでも同じ動きをするコードには足さない。
- 手で実行する道具で、目標の点数は決めない。残してよい変更が多く表示されるためである。

## Git

- `main` への直接コミットは lefthook が止める。ブランチを切って PR にする。
- コミットメッセージは `[type] short description` (type: feat, fix, docs, refactor, test, chore)。
- 人が作成する PR のタイトルと本文は日本語で書く。
- 人が作成する PR のタイトルにはコミットメッセージと同じ `[type]` を付ける。
- squash マージでは PR タイトルがコミット件名になり、接頭辞が無いと CHANGELOG の分類が「Changed」の受け皿に落ちる。
- Renovate が生成した PR は上の規約の例外であり、タイトル、本文、ブランチを直接変更しない。
- 表示や生成内容を変える場合は `renovate.json5` を変更する。
- minor、patch、digest の更新と digest の固定だけの Renovate PR は、GitHub Actions の digest だけの更新や固定と、脆弱性アラートから作られたものを除き、必須チェック `ci` が通ると GitHub の auto-merge で squash マージされる (`renovate.json5` の `automerge` と、リポジトリ設定の Allow auto-merge による)。main へのマージではイメージは公開されず、デプロイ先に入るのは次のリリースのイメージである。
- `separateMajorMinor: false` のグループ (`bun toolchain`、`oxc toolchain`、`zizmor`) だけは GitHub の auto-merge を使わず、`ci` が通った後の、予定の時間 (`renovate.json5` の `schedule`) の中の Renovate の実行で Renovate 自身がマージする。Renovate は一度有効にした GitHub の auto-merge を解除しないため、使うと後から major が加わった PR もマージされる。
- major 更新を含む Renovate PR、GitHub Actions の digest だけの更新や固定、脆弱性アラートから作られた PR は人がマージする。CI が落ちた Renovate PR は人が原因を調べ、自動マージの対象の PR は、`ci` が通れば上の 2 つの方法で自動マージされる。main 更新や競合では、次の予定の時間の Renovate の自動再生成を待つか、PR 本文のチェックボックスで再生成を頼む。人がマージする PR は、更新後の head で CI 成功を確認する。
- Release: `/release <version>` skill (`.agents/skills/release/SKILL.md`) で行う。GitHub Release の公開で GHCR (`ghcr.io/atefandrus/ratatoskr`) へイメージが公開される (流れは [docs/deployment.md](docs/deployment.md))。リリースノートは GitHub の自動生成に任せ、マイグレーション、環境変数、デプロイ先の手作業があるときだけ移行とデプロイ後の確認の節を前に付ける。
- デプロイ先に固有の手順 (公開前の準備、公開後の切り替わりの確認、基盤の記録との照合) はこのリポジトリに置かない。運用者は checkout の直下の `.ops` (git とイメージのビルドの対象外) に置き、入口は `.ops/README.md` である。release skill と production-investigation skill は、`.ops/README.md` を読めたらそれに従い、読めなければ一般の手順に従って、報告に「デプロイ先の手順を読めなかった」と書く。
- このリポジトリは公開である。Issue と PR のタイトル、本文、コメント、コミットの件名と本文、リリースノートなど、公開の場所に書く文に、運用者の環境の名前と構成 (クラスタ、namespace、非公開のリポジトリ、ネットワーク、ホスト) と、運用中の実測値 (件数、割合、容量、時間) を書かない。設計の理由は値を出さずに書く。調査の報告をチャットに返すのは対象外で、公開の場所へ写すときにこの規則に従う。過去のコミットの件名から作る CHANGELOG の行と git の履歴は書き換えない。
- main への直接 push はリリースコミットだけで、`scripts/release-publish.sh` が行う。Claude Code に許可するのはこのスクリプトの起動だけで、各自の `.claude/settings.local.json` に `Bash(/bin/bash <リポジトリの絶対パス>/scripts/release-publish.sh *)` を置く。`git push` 自体の許可ルールは足さない。`bun run` や相対パスで許可しないのは、package.json の scripts、`node_modules/.bin`、cwd に置いた同名ファイルで実行内容を差し替えられるためである。スクリプトは作業中のリポジトリで commit や push をせず、PATH をシステムのディレクトリ (`/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`) に固定したうえで、作業ツリーから 2 ファイルのバイト列だけを読んで、GIT_* 環境変数を外した一時 bare リポジトリで commit を組み立て、検証した object ID だけを push する。作業中のリポジトリの設定と状態 (clean filter、hook、replace refs、core.fsmonitor、remote の pushurl や vcs helper など) で、検査した内容と push される内容をずらしたり、別のコマンドを実行させたりできるためである。push より前に作業中のリポジトリで実行する git は `rev-parse --verify HEAD` だけにとどめる。検査や組み立てを作業中のリポジトリへ移すと、許可が任意の内容を main へ push する経路になる。

## Gotchas

- `mise.toml` の bun 版が SSOT。`Dockerfile` の 2 つの base image タグ (依存取得の slim と実行の distroless) と `bun.lock` の `bun-types` を同じ patch に揃えないと CI の drift-check が落ちる。
- 本番のイメージは distroless でシェルを持たない。`bun run <script>` は package.json の script を実行する前に外部のシェル (bash、sh、zsh) を探すので、`--shell=bun` を付けても `MissingShell` で失敗する。コンテナの中では `bun run src/cli.ts` のようにファイルを直接実行し、Dockerfile の `RUN` と `HEALTHCHECK` も release ステージではシェル形式で書かない。
- Bun の `.env` 自動読み込みは `bun run` 経由で効かないことがあるため、`src/config/index.ts` が `.env.local` と `.env` を自分で読む。
- `bun:sqlite` の `changes` は外部キーの連鎖削除分も含む。削除件数の厳密な検証には使わない。
- X 側の仕様が変わったときは `/admin/exchanges` と `/admin/observations?errors=1` で生応答を確認する。
