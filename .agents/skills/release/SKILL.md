---
name: release
description: Run the ratatoskr release process. Use when cutting a new version (e.g. `/release 0.7.0`) — bumps the version, generates a versioned CHANGELOG.md, commits, tags, pushes, and publishes a GitHub release with automatically generated notes, which triggers the GHCR image publish, then checks the switch at the deployment target.
---

# Release Workflow

ratatoskr の v<version> をリリースする。
GitHub Release の公開を契機に `.github/workflows/publish-image.yml` が GHCR へイメージを公開する。
流れの詳細は [docs/deployment.md](../../../docs/deployment.md) の「4. Release からのデプロイ」にある。

デプロイ先に固有の手順は、リポジトリの直下の `.ops/README.md` にある (運用者が置く。git の対象外)。
始める前に読み、読めたら Step 2 と Step 4 でその手順に従う。
読めなければ、この文書の一般の手順に従い、最後の報告に「デプロイ先の手順を読めなかった」と書く。
このリポジトリは公開なので、リリースノートにデプロイ先の環境の名前と構成を書かない (AGENTS.md の Release の項)。

コミット、push、Release 作成は `scripts/release-publish.sh` だけが行う。
`.claude/settings.local.json` の許可ルールは `/bin/bash <リポジトリの絶対パス>/scripts/release-publish.sh` の起動だけを許可しており、`git push` そのものは許可していない。
ルールに一致させるため、スクリプトは必ずこの形 (`/bin/bash` とリポジトリの絶対パス) で起動する。
スクリプトが失敗したときに、同じ操作を `git commit` や `git push` の直接実行で代替しない。失敗の内容をユーザーに報告して止まる。

## Step 1: Prepare

```bash
bun run release:prepare <version>
```

main が origin/main と一致しクリーンであることを確かめ、依存を `bun.lock` どおりに入れ直して `bun run check` を通してから、`package.json` の version と CHANGELOG.md を更新する。
最後に、前回のタグから `src/db/schema.ts`、`src/config/`、`Dockerfile`、`docs/deployment.md` に入った差分の統計を出す。

`git diff` で、`package.json` は version の 1 行だけが変わり、CHANGELOG.md の先頭見出しが `## [<version>]` であることを確認する。

## Step 2: Decide the Operator Notes

GitHub の自動生成ノートは PR タイトルを並べるだけで、デプロイ時に必要な手順を含まない。
Step 1 が出した差分に次のいずれかがあるときだけ、自動生成ノートの前に付ける節を書く。

| 差分 | 書く節 |
| ---- | ---- |
| `SCHEMA_VERSION` の変更 | `## 移行`: 起動時に走るマイグレーションと、既存データや既存の経路の挙動がどうなるか |
| 環境変数の追加・変更・既定値の変更 | `## デプロイ後の確認` の冒頭: 運用者が値を設定する必要があるか、不要か |
| Dockerfile や永続ボリューム、デプロイ先の定義の手作業 | `## 移行`: 必要な手作業 |
| 観測で確かめるべき挙動の変更 | `## デプロイ後の確認`: `/health`、`/watch list`、`bun run cli admin /admin/...` で何を見るか |

Renovate による Dockerfile の bun 更新のように、運用者の作業が要らない差分では節を書かない。
節の中身は対象 PR の本文を読んで書き、推測で埋めない。
ノートのファイルはリポジトリの外 (スクラッチ領域) に置く。リポジトリ内に置くと作業ツリーが汚れ、Step 3 が止まる。

公開した後は、デプロイ先がすぐ新しいイメージを使いうる。
環境変数の追加、変更、既定値の変更、永続ボリュームや定義の手作業があるときは、公開の前に済ませる。
Step 1 の差分の統計は前回のタグからだけなので、要る作業は、デプロイ先で動いているバージョン (`/health` の `version`) より後の各 Release の移行の節と、今回の対象 PR の本文と差分を読んで決める。
`.ops/README.md` を読めたら、そこにある公開前の手順に従う。
読めなければ、デプロイ先に入れておくべき値と作業をユーザーに示して済んだかを尋ね、済んだという回答を得るまで Step 3 に進まない。

Step 3 の直前に、デプロイ先の `/health` の `now` を記録する。
宛先は管理 API と同じ (`bun run cli admin` が使う `ADMIN_BASE_URL`。production-investigation skill の 1 節に、CLI と同じ読み込みで origin を出すコマンドがある)。
`.ops/README.md` がデプロイ先の宛先を名指していればその origin (スキーム、host、ポート) と一致すること、名指していなければその origin がデプロイ先だとユーザーが答えたことを確認し、Step 4 でも同じ origin を使う。
既定の `localhost:3000` は手元の開発用のプロセスでありうるので、デプロイ先とはみなさない。
同時に `version` も記録する。`version` がすでに `<version>` なら (同じバージョン番号で作ったイメージが動いている)、再起動と切り替わりを見分けられないので、`.ops/README.md` の手順で動いているイメージの digest を確かめられる場合のほかは、Step 4 の 3 で切り替わりの確認を省く。
`now` はそのプロセスの時計の現在時刻で、Step 4 では `startedAt` がこれより後のプロセスだけを新しいとみなす。
同じプロセスの時計どうしを比べるので、手元の時計とのずれに左右されない。
宛先を確認できないとき、または `/health` に届かないときは、記録できなかったことを報告に書き、Step 4 の 3 で切り替わりの確認を省く。
Step 3 を再実行するときは、最初の公開の前に記録した `now` を使う。公開した後に取り直すと、切り替わった後のプロセスの時刻を基準にしてしまう。最初の値が残っていなければ、切り替わりの確認を省く。

## Step 3: Publish

```bash
# 節が無い場合
/bin/bash <リポジトリの絶対パス>/scripts/release-publish.sh <version>
# 節がある場合
/bin/bash <リポジトリの絶対パス>/scripts/release-publish.sh <version> <notes-file>
```

スクリプトは作業中のリポジトリで commit や push をしない。
作業ツリーからは `package.json` と CHANGELOG.md のバイト列だけを読み、GIT_* 環境変数を外した一時 bare リポジトリで次を行う。

1. `https://github.com/AtefAndrus/ratatoskr.git` の main を取得し、作業中のリポジトリの HEAD と一致することを確かめる
2. `package.json` が main の内容から version を `<version>` にしただけであること、CHANGELOG.md の先頭見出しが `<version>` であることを確かめる
3. 2 ファイルから blob、tree、commit を組み立て、tree が main から 2 ファイルの内容変更だけであることを検証する
4. その commit を main とタグ `v<version>` として `--atomic --no-follow-tags --no-verify` で push する。main が取得時から動いていたり、タグが既にあったりすれば lease で拒否される
5. push の終了コードではなく GitHub の ref を読み直して成否を決め、成功したら作業中のリポジトリの main とタグを揃え、`gh release create --generate-notes --verify-tag` を実行する

main の ruleset は必須ステータスチェックを課すが Admin ロールはバイパスでき、push は通る。
検査は Step 1 の `bun run check` で済んでおり、リリースコミットで変わるのは版の文字列と CHANGELOG だけである。

失敗したときは次のとおりに扱う。

- push が反映されなかったと表示された場合、作業中のリポジトリは変わっていない。表示された原因を解消し、同じコマンドを再実行する。
- push は済んだが Release の作成に失敗した場合、同じコマンドを再実行する。GitHub に `v<version>` のタグがあり、そのコミットの `package.json` が `<version>` なら、push を省いて Release の作成だけを行う。
- push 後の GitHub が想定と違うと表示された場合は、再実行せずにユーザーに報告する。
- ローカルへの反映や index の同期に失敗したという警告だけが出た場合、リリースは完了している。警告に表示されたコマンドで揃える。どれも作業ツリーを変えないので、再実行までに加えた編集は残る。
- push は済んだが GitHub Release の作成で gh が失敗を返した場合も、同じコマンドを再実行する。Release が既に公開されていれば、作り直さずにその URL を表示する。同じタグの下書きがある場合は、デプロイが走らないまま完了扱いにしないよう停止するので、下書きをユーザーに見せて公開か削除かを決めてもらう。

## Step 4: Verify

1. スクリプトが最後に出力した Release の URL を開ける: `gh release view v<version>`
2. イメージ公開の workflow が成功し、GHCR に `v<version>` のタグがある。
   リリースコミットの Release の実行を `gh run list --workflow publish-image.yml --event release --commit "$(git rev-parse "v<version>^{commit}")" --json databaseId,status,conclusion` で探し、`gh run watch <databaseId> --exit-status` で終わるまで待つ。
   `--event release` で絞るのは、同じコミットの手動実行 (コミットの SHA のタグだけを付ける) を取り違えないためである。
   公開直後は実行が一覧に出るまで数秒かかり、`-L 1` で最新の実行を見ると前回の成功を今回のものと取り違える。空の一覧はまだ始まっていないことを示し、成功を示さない。
   成功したら、タグの digest を読む。

   ```bash
   t=$(curl -fsS 'https://ghcr.io/token?scope=repository:atefandrus/ratatoskr:pull' | jq -r .token)
   curl -fsSI -H "Authorization: Bearer $t" \
     -H 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json' \
     https://ghcr.io/v2/atefandrus/ratatoskr/manifests/v<version> | grep -i docker-content-digest
   ```

3. デプロイ先が新しいバージョンに切り替わった。
   `.ops/README.md` を読めたら、そこにある公開後の確認に従う。
   読めなければ、Step 2 で記録した `now` を基準に、公開から 90 分以内に宛先の `/health` が HTTP 200 で、`version` に `<version>` を、`startedAt` に `now` より後の時刻を返すかを数分おきに見る。
   Discord に接続していないプロセスも `version` と `startedAt` を 503 で返すので、状態コードも見る。
   期限までに揃わなければ、または `now` を記録できなかったときは、「イメージは公開した。デプロイ先での切り替わりは確認していない」と報告する。
   スキーマを上げたリリースでは、マイグレーションの確定後に前のイメージへ戻すと前のバージョンが起動を拒否するので、戻さずに直したバージョンを出し直す。
4. Release の URL、イメージの digest、切り替わりを確認できたか (確認した手段) をユーザーに報告する。
