# デプロイ

ratatoskr は、Release の公開で GHCR (`ghcr.io/atefandrus/ratatoskr`) へ公開するコンテナイメージで動かす。
この文書は、Docker と Kubernetes のどちらで動かす場合にも共通する要件と手順を書く。
デプロイ先ごとの具体的な定義 (manifest、Secret の管理、公開の経路) は運用者が持ち、このリポジトリには置かない。

## 前提

- Discord Developer Portal で Bot を作成し、Bot Token と Application ID を控えている。
- 受信用の X アカウントを用意し、ブラウザでログインして Cookie の `auth_token` と `ct0` を控えている。

## 1. 構成

イメージは次の前提で作ってある。

- `linux/amd64` だけを公開している。
- プロセスは UID 1000、GID 1000 で動く。
- SQLite の置き場は `/app/data` (`DATABASE_PATH` は `/app/data/ratatoskr.db` に設定済み)。
- `/health` と `/admin/*` は 3000 番ポート (`HEALTH_PORT` の既定値) で待ち受ける。Dockerfile の `HEALTHCHECK` も 3000 番の `/health` を見るので、コンテナの中では `HEALTH_PORT` を変えず、外へ出すポートはポートの転送や Service で変える。
- distroless でシェルを持たない。コンテナの中で CLI を使うときは、package.json の script を実行する `bun run cli` が `MissingShell` で失敗するので、`bun run src/cli.ts` を直接実行する。起動コマンドや probe を上書きするときも、シェルを経由する形 (`sh -c` など) は使えない。

どこで動かす場合も、次を守る。

- 動かすプロセスは 1 つだけにする。同じ Discord の Token で 2 つのプロセスが接続しないよう、別の環境へ移すときは片方の停止を確認してからもう片方を起動する。
- イメージは tag と digest で固定する (`ghcr.io/atefandrus/ratatoskr:v<version>@sha256:<digest>`)。`latest` は付けていない。
- 管理 API は認証付きでも中身は運用データなので、インターネットに直接出さず、運用者だけが届く経路に公開する。

### Docker で動かす

環境変数をファイル (「2. 永続ボリュームと環境変数」) に書き、名前付きボリュームを `/app/data` にマウントする。
環境変数のファイルは Token と鍵を含むので、リポジトリの checkout の外に置き、所有者だけが読めるようにする。
名前付きボリュームは初回のマウントでイメージの `/app/data` の所有者を引き継ぐ。
ホストのディレクトリをマウントするときは、コンテナの中の UID 1000 が書き込めるようにする。rootless Docker や `userns-remap` では、コンテナの中の UID 1000 はホストの別の UID に対応する。

```bash
docker run -d --name ratatoskr --restart unless-stopped --stop-timeout 30 \
  --env-file /etc/ratatoskr/ratatoskr.env \
  -v ratatoskr-data:/app/data \
  -p 127.0.0.1:3000:3000 \
  ghcr.io/atefandrus/ratatoskr:v<version>@sha256:<digest>
```

停止時は送信中の 1 件が終わって結果を保存するまで待ち、保存に失敗した結果は DB を閉じる前にもう一度保存する。
未着手の行と停止中に投入した行はキューに残り、次の起動時に送信対象になる。
埋め込みの修復も待つので、既定の 10 秒より長い停止の猶予 (`--stop-timeout`) を付ける。
更新するときは、古いコンテナを止めて消してから、新しい tag と digest で同じコマンドを実行する。

### Kubernetes で動かす

定義には次を含める。

- `replicas: 1` の StatefulSet。旧 Pod が終わってから新しい Pod を起動するので、更新のたびに短い停止がある。Deployment の `spec.strategy.type: Recreate` も更新では旧 Pod の終了を待つが、Pod を手で消したときは旧 Pod の終了を待たずに代わりの Pod を作るので、同じ Token で 2 つのプロセスが接続しうる。
- `/app/data` にマウントする PersistentVolumeClaim。定義を消してもデータが消えないようにする。StatefulSet の `volumeClaimTemplates` で作るなら `persistentVolumeClaimRetentionPolicy` の `whenDeleted` と `whenScaled` を `Retain` にし、PVC を別の manifest で置くなら GitOps の prune の対象から外す。どちらでも、PVC が消えたときに中身が消えないよう、PersistentVolume の `persistentVolumeReclaimPolicy` を `Retain` にする。StorageClass の `reclaimPolicy` が効くのは新しく作られる PV だけなので、既にある PV はその PV の値を確認して変える。`fsGroup` で所有者を変えられないボリューム (`hostPath` など) では、UID 1000 が書き込めるようにマウント元の所有者を合わせる。SQLite は WAL を使うので、NFS のようなネットワークのファイルシステムではなく、ノードのローカルのディスクかブロックストレージを使う。
- Pod の `securityContext` で `runAsUser: 1000`、`runAsGroup: 1000`、`fsGroup: 1000`。
- 環境変数を入れた Secret を `envFrom` で読む。
- `/health` の readinessProbe。
  Discord への再接続中も 503 を返す。
  再接続の途中でコンテナが再起動するのを防ぐため、livenessProbe には `/health` を使わない。
  起動時はマイグレーションが終わってから HTTP サーバーが起動するので、startupProbe を置くならその間に再起動させない猶予を持たせる。
- 管理 API を運用者に届ける Service と、必要なら運用者だけが届く経路の Ingress。
  readinessProbe が失敗して Pod が Service の転送先から外れると、その Pod の管理 API にも Service 経由ではアクセスできなくなる。

## 2. 永続ボリュームと環境変数

SQLite に受信アカウントの認証情報、Web Push の鍵、監視対象、運用データを保存するので、`/app/data` を永続ボリュームにする。
このボリュームには秘密の値が入るので、バックアップも同じ扱いにする。
Bot と DB を開く CLI コマンドは、DB 本体と補助ファイル (`-wal` と `-shm`) の読み書きを所有者に限る (0600)。
新しく作るディレクトリは 0700 とし、既存のマウント先の権限は変えない。
ボリュームのディレクトリには Bot がファイルを作成、削除できる権限が要る。
既存の DB を移すときは、Bot を停止して、本体と残っている補助ファイルの所有者を Bot の実行 UID に合わせる。
DB を開く CLI やバックアップも同じ UID で実行する。
グループの権限で DB を読んでいた別のユーザーは、0600 に変わると DB を開けなくなる。
ファイルの権限を変更できない場合は、警告が出てほかのユーザーが読める状態が続きうる。
所有者を変更できない場合は、Bot の実行 UID をファイルの所有者に合わせる。

環境変数には少なくとも次を入れる。

| 名前 | 値 |
| ---- | -- |
| `DISCORD_TOKEN` | Bot Token |
| `DISCORD_APPLICATION_ID` | Application ID |
| `ADMIN_API_SECRET` | `openssl rand -hex 32` で生成した値 |

その他の値は README の環境変数一覧を参照する。

## 3. 受信アカウントの登録

起動してログに `Discord client ready` と `HTTP server started` が出たら、コンテナの中で受信アカウントを登録する。
CLI は Cookie を非表示入力で受け取るので、端末を割り当てて (`-it`) 実行する。
値の取り方と CLI の詳細は [setup.md](setup.md#受信用-x-アカウント) を参照する。

```bash
docker exec -it ratatoskr bun run src/cli.ts receiver:add main
kubectl exec -it -n <namespace> <Pod> -- bun run src/cli.ts receiver:add main
```

1 分以内にログへ `AutoPush subscription created` と `Web Push subscription registered with X` が出れば、購読の作成と X への登録が済んでいる。
その後に `/health` の `receivers[]` のうち `label` が追加したアカウントの行で `autopushConnected` が `true` になれば、Mozilla AutoPush に接続している。
Web Push の通知が届くかは、監視対象を登録した後に、その投稿の通知が `/admin/notifications` に、追加したアカウントの `receiverId` (`/admin/receivers` でその `label` の行の `id`) で残るかで確認する。Discord に投稿が届いたことだけでは分からない (内部 GraphQL の取得も同じ投稿を拾って送るため)。
続けて Discord サーバーで `/watch add account:<X アカウント名>` を実行し、監視対象を登録する。

## 4. Release からのデプロイ

GitHub Release を公開すると、`.github/workflows/publish-image.yml` がイメージをビルドし、Release のタグ名 (`v0.9.0` など) で GHCR へ push する (「5. GHCR へのイメージ公開」を参照)。
デプロイ先では、そのタグと digest にイメージを替えて起動し直す。
手で替えるほか、Kubernetes では GitOps の image automation で、`v<major>.<minor>.<patch>` の形のタグのうち semver で最も新しいものと、その digest を定義へ書き戻させることもできる。

公開したイメージに切り替わったかは、デプロイ先で動いているコンテナのイメージの manifest の digest が、公開したタグの digest (レジストリが返す `Docker-Content-Digest`) と一致することで確認する。Docker ではイメージ ID ではなく、`docker image inspect` の `RepoDigests` の `ghcr.io/atefandrus/ratatoskr@sha256:...` を比べる。Kubernetes では、同じ `containerStatuses[]` の要素の `state.running` があり `ready` が `true` であること (起動に失敗して再起動を待つコンテナも新しい `imageID` を示すため) を確認したうえで、その `imageID` が `ghcr.io/atefandrus/ratatoskr@sha256:...` の形ならその digest を比べる。コンテナランタイムによってはイメージ設定の digest を返し、そのときは manifest の digest と一致しない。
`/health` は、HTTP 200 で新しい `version` を返せば、新しいバージョンのプロセスが Discord に接続して動いていることを示す。`version` は `package.json` の値なので、同じバージョン番号で作った別のイメージと区別しない。
Discord に接続していないプロセスも `version` と `startedAt` を HTTP 503 で返すので、状態コードも見る。

起動時のマイグレーションが確定した後でイメージを前のバージョンへ戻すと、DB のスキーマが新しすぎて前のバージョンは起動を拒む (`src/db/schema.ts` の `applyMigrations`)。
スキーマを上げるリリースで問題が出たときは、前のバージョンへ戻さずに、直したバージョンを出し直す。

## 5. GHCR へのイメージ公開

`.github/workflows/publish-image.yml` は、Release の公開を契機に Docker イメージをビルドし、`ghcr.io/atefandrus/ratatoskr` へ push する。

- prerelease の公開では動かず、prerelease を後から正式版に変えたときに動く。GitHub Actions の画面から手動実行もできる。
- タグは Release のタグ名 (`v0.7.0` など) とコミットの完全な SHA の 2 つで、`latest` は付けない。手動実行では完全な SHA だけを付ける。
- Release のタグ名は `v<major>.<minor>.<patch>` の形でなければ失敗する。
- push の前に各タグがレジストリに既にあるかを確かめ、あれば push せずに失敗する。GHCR はタグを書き換え不可にできないため、同じタグの上書きをここで防ぐ。存在を確かめられなかった場合 (認証やネットワークの失敗) も push しない。
- そのため、push まで済んだ実行の再実行や、Release で公開済みのコミットでの手動実行は失敗する。公開済みのコミットに新しい Release を付けても、コミットの SHA のタグが重なるので失敗する。出し直すには新しいコミットが要り、Release 経由なら、その新しいコミットに Release を作る。
- イメージを使う側はタグではなく digest で固定する。
- push した digest には `actions/attest` で build provenance を付け、GHCR に置く。`gh attestation verify oci://ghcr.io/atefandrus/ratatoskr@<digest> --repo AtefAndrus/ratatoskr` で検証できる。

個人アカウントの package は初回公開時に private で作られる。
初回の公開が済んだら、リポジトリ所有者が GitHub のプロフィールの **Packages** から `ratatoskr` を開き、**Package settings** の **Danger Zone** → **Change visibility** で **Public** に切り替える。
public から private へは戻せない。

## 6. 動作確認

- `/health` が 200 を返し、本文の `receivers[].autopushConnected` が `true` になっている。
- ログに `Target configured on receiver` が出ていれば、追加した受信アカウントにも監視対象のフォローが行き渡っている。
- 管理 API の使い方は [admin-api.md](admin-api.md) を参照する。

## トラブルシューティング

| 症状 | 確認 |
| ---- | ---- |
| `Receiver provisioning failed` が繰り返し出る | ログの `error` を見る。X が 401/403 を返しているなら Cookie の失効なので、コンテナの中で `bun run src/cli.ts receiver:update <label>` を実行して更新する (再起動は不要)。それ以外は Mozilla AutoPush か DB 側の障害で、Cookie を入れ直しても直らない |
| `/watch add` が「X 側の設定に失敗しました」を返す | 受信アカウントが未登録か、Cookie が失効している。`/admin/exchanges?source=x_target_notifications` で応答を見る |
| 通知が届かない | `/admin/metrics` の `receivers[].lastNotificationAt` と `/admin/observations?errors=1` を見る |
| 同じ投稿が 2 回届く | `/admin/posts/<postId>` でたどる (読み方は [admin-api.md](admin-api.md#投稿-1-件をたどる))。別の監視対象の投稿先が同じチャンネルを指していてリポストが両方から届いた場合や、Discord が受理した後で送信済みを記録する前にプロセスが止まって送り直した場合がある |
| Release を出してもバージョンが変わらない | GHCR に `v<version>` のタグがあるかを見る。あれば、デプロイ先がそのタグと digest に替えたか、新しいコンテナが起動に失敗していないかをログで見る |
