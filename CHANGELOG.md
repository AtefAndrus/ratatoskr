# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).



## [0.10.5] - 2026-12-31


### Fixed

- 空の DATABASE_PATH を Bot と CLI の両方で拒否する (#171)
- Discord の送信停止と接続判定、空の DB パスを直す (#172)
- DB の読み取り権限と X への認証付き要求の宛先を制限する (#173)


## [0.10.4] - 2026-12-30


### Fixed

- 削除済みチャンネルへの再送を CLI から止められるようにする (#168)
- 内部エラーを終了コードに反映し、停止後の定期取得を防ぐ (#169)


### Testing

- DB を閉じるだけの後処理をテスト共通の using にまとめる (#170)


## [0.10.3] - 2026-12-29


### Fixed

- スレッドを投稿先にするとき、スレッドでの送信権限を確認する (#164)
- 最後の投稿先の削除と監視の停止を同時に確定する (#165)
- キューへの書き込みに失敗した後の再起動で投稿が抜けないようにする (#166)


### Testing

- 変異テストの道具を足し、停止と購読の取り直しのテストを補う (#161)
- 手元のテストでアプリのログを出さない (#167)


## [0.10.2] - 2026-12-28


### Dependencies

- Update dependency jdx/mise to v2026.12.16 (#155)
- Update dependency discord.js to v14.29.0 (#156)
- Update jdx/mise-action action to v5.7.0 (#157)
- Update dependency jdx/mise to v2026.12.17 (#160)


### Fixed

- Discord の応答待ちで取得と通知処理が止まるのを防ぐ (#159)


## [0.10.1] - 2026-12-26


### Dependencies

- Update all non-major dependencies (#150)
- Update oxc toolchain (#152)


### Fixed

- 再登録、フォロー設定の記録、登録直後の返信の取りこぼしを直す (#153)
- 入れ替わった受信アカウントの行に、購読と登録時刻を書かない (#154)


## [0.10.0] - 2026-12-25


### Added

- 動いたまま取得が途切れた間の投稿を、回復した後に補完する (#149)


### Documentation

- 補完で投稿が抜ける条件と、絞り込みを変えたときの動作を書き足す (#147)


### Fixed

- 別の接続の書き込みと重なっても、キューへの投入と取得を失敗させない (#138)
- 補完の途中で止まった後の投稿の取りこぼしを直す (#140)
- 送り直した投稿が Discord に二重に届くことを減らす (#141)
- リリースの後処理で、手元の設定に仕掛けたコマンドを実行しない (#148)


### Refactoring

- 何もしていないチャンネルの重複除去を外す (#139)


### Testing

- 送信キューのモデル検査と、コードとの照合を足す (#137)
- 壊しても気付けなかった中継の動作のテストを足す (#144)
- 接続、設定、管理 API のテストを足し、待ち時間を減らす (#146)


## [0.9.2] - 2026-12-22


### Dependencies

- Update oxc toolchain (#100)
- Update all non-major dependencies (#112)
- Update jdx/mise-action action to v5.6.2 (#113)
- Update dependency jdx/mise to v2026.12.10 (#114)


### Documentation

- デプロイ先に固有の手順を公開の文書から外し、.ops から読む (#109)
- README をほかの Discord Bot の OSS に近い構成にする (#128)


### Fixed

- 監視対象の設定が失敗したときも X の応答を保存する (#119)
- CLI で入力した認証情報が壊れた形で保存されるのを防ぐ (#132)
- 送信後の記録に失敗した投稿が起動まで残るのを防ぐ (#133)
- 名前の重なる監視対象に Web Push の通知を取り違えない (#134)
- ほかのアカウントに移ったユーザー名を登録できるようにする (#135)


### Refactoring

- X への要求ヘッダーと時間切れの組み立てを 1 か所にまとめる (#115)
- 使われていない関数と戻り値を消す (#116)
- /watch の処理をサブコマンドごとの関数に分ける (#117)
- Web Push の購読の用意を受信の監督から分ける (#118)
- 重複した小さな関数と型を 1 か所にまとめる (#120)
- 内部 GraphQL の要求、設定、応答の解析をファイルで分ける (#121)
- 停止中の投稿の補完を終える条件と、取得の種類を読みやすくする (#122)
- 投稿 URL のドメインの定義と規則を 1 か所にまとめる (#123)
- 送信キューに入れた結果と投稿の対応を単純にする (#125)
- 管理 API の一覧のクエリの読み取りと、受け付ける値の定義をまとめる (#127)
- 同じ内容の型の定義を 1 つにまとめる (#129)


### Testing

- 偽の GraphQL クライアントの型変換を unknown 経由に揃える (#111)
- 壊しても通っていた確認を、壊れたら落ちるようにする (#124)
- テストの組み立ての重複を helpers にまとめる (#130)


## [0.9.1] - 2026-12-15


### Fixed

- 起動の失敗で終了し、壊れた pair と until の時差の + を受け流す (#107)


## [0.9.0] - 2026-12-15


### Added

- 古い記録、再起動、pair ごとの失敗を監査で確認できるようにする (#106)


## [0.8.10] - 2026-12-15


### Dependencies

- Update all non-major dependencies (#91)
- Update oxc toolchain (#92)
- Update zizmor (#93)
- Update all non-major dependencies (#95)
- Update oxc toolchain (#96)
- Update all non-major dependencies (#97)
- Update bun toolchain to v1.4.5 (#98)
- Update all non-major dependencies (#99)
- Update zizmor (#101)
- Update all non-major dependencies (#102)
- Update all non-major dependencies (#103)


### Documentation

- 本番を talos2 の Kubernetes に移し、Coolify のデプロイを外す (#86)
- リリース手順と AGENTS.md を Flux による本番のデプロイに合わせる (#87)
- 管理 API の tailnet の宛先を ratatoskr に改める (#88)


### Fixed

- 404 が返った transaction pair を辞書の取り直しまで使わない (#105)


## [0.8.9] - 2026-10-29


### Dependencies

- Update all non-major dependencies (#57)
- Update oxc toolchain (#70)
- Update zizmor (#71)


### Fixed

- 内部 GraphQL の取得結果から監視対象の表示名を取り直す (#82)
- 生応答本文の整理を 100 観測ずつに分け、毎時の停止を短くする (#84)
- 失敗した観測の一覧を部分索引で引き、管理 API の時間切れをなくす (#83)
- 配信の再試行ループを DB の例外で止めない (#85)


## [0.8.8] - 2026-10-22


### Fixed

- Bun 1.4.4 で鍵が漏えいした eMudhra の CA の証明書を拒否する (#81)


### Testing

- フックから動くテストに GIT_* を渡さず、行数の実行計画を確かめる (#80)


## [0.8.7] - 2026-10-19


### Fixed

- 管理 API の DB 読み取りを読み取り専用の子プロセスで動かす (#79)


## [0.8.6] - 2026-10-19


### Fixed

- /admin/metrics の行数の数え方を 1 回の count(*) に戻す (#78)


## [0.8.5] - 2026-10-19


### Fixed

- /admin/metrics の行数を小分けに数えて処理を返す (#77)


## [0.8.4] - 2026-10-19


### Fixed

- 観測済みの判定を投稿 ID の索引から引く (#76)


## [0.8.3] - 2026-10-19


### Documentation

- 戻されたデプロイの原因を Coolify のログで特定する手順を足す (#73)
- 戻されたデプロイの調査でヘルスチェックの失敗の種類を先に切り分ける (#75)


### Fixed

- Release-publish のテストで親の GIT_* を子の git に継承しない (#72)
- 認証が切れた受信アカウントの担当を残りの受信に重ねて持たせる (#74)


## [0.8.2] - 2026-10-18


### Fixed

- 補完の既知境界を受信アカウントごとの索引で引く (#68)


## [0.8.1] - 2026-10-17


### Fixed

- イベントループの停止を検出してログに出す (#67)


## [0.8.0] - 2026-10-17


### Added

- 投稿 ID で通知、観測、投稿先ごとのキュー状態を引く管理 API を足す (#64)


### Documentation

- リリースの確認でリリースコミットの deploy 実行を見る (#63)


## [0.7.2] - 2026-10-14


### Fixed

- デプロイ workflow で新しい版が本番で動き始めるまで待つ (#62)


## [0.7.1] - 2026-10-13


### Fixed

- 保持期間の整理を小分けにしてプロセス全体を止めないようにする (#61)


## [0.7.0] - 2026-10-13


### Added

- Release の公開で GHCR へコンテナイメージを公開する (#58)


### Dependencies

- Update oxc toolchain (#51)
- Update jdx/mise-action action to v5 (#55)
- Update all non-major dependencies (#52)


### Fixed

- イメージ公開の起動と既存タグの確認を disqord と揃える (#59)
- 補完の空回りを止め、再観測の重複記録をやめる (#60)


### Testing

- Web Push 判定テストの notify をモジュールスコープへ移す (#56)


## [0.6.1] - 2026-10-01


### Dependencies

- Update zizmor (#46)
- Update all non-major dependencies (#37)
- Update bun toolchain to v1.4.2 (#45)
- Update oxc toolchain (#47)
- Update all non-major dependencies (#50)


### Documentation

- Renovate PR の扱いを AGENTS.md に追記する (#53)


### Fixed

- 埋め込みが付かなかった FxEmbed の配信を抑止の付け外しで修復する (#54)


### Testing

- 実在しうる投稿 ID を作るヘルパーを共有する (#43)


## [0.6.0] - 2026-09-10


### Added

- /watch add でプロフィール URL を受け付ける (#40)
- 画像付き投稿だけを流す設定を経路ごとに持たせる (#41)


## [0.5.1] - 2026-09-07


### Fixed

- Discord ステータスの表示を再接続後も維持する (#38)


## [0.5.0] - 2026-09-05


### Added

- 管理 API を CLI から叩けるようにする (#33)
- 停止中の未配信投稿を復帰後に補完する (#35)


### Documentation

- 管理 API のヘルパで HTTP 状態を落とさない (#32)


## [0.4.0] - 2026-09-05


### Changed

- 監視対象の増加に耐えるようにし、認証切れを検知できるようにする (#30)


## [0.3.4] - 2026-09-05


### Fixed

- Watch のアカウント表示順を直す (#28)


## [0.3.3] - 2026-09-05


### Changed

- Watch コマンドのアカウント表示と削除処理を修正する (#25)


### Documentation

- 永続ボリュームは初回デプロイ前に付ける理由を書く (#22)
- 管理 API の source 一覧に x_tweet_lookup を足す (#23)


## [0.3.2] - 2026-09-04


### Added

- /watch add のアカウント名にも登録済みの候補を出す (#20)


## [0.3.1] - 2026-09-04


### Added

- /watch の応答を Markdown で見出しと箇条書きに整える (#18)


## [0.3.0] - 2026-09-04


### Added

- 経路ごとに送る投稿種別を選べるようにする (#16)


## [0.2.1] - 2026-09-04


### Added

- リポストの URL を元投稿者のハンドル入りにし、削除応答を簡潔にする (#14)


### Documentation

- README を導入手順に絞り、設定の詳細を docs/setup.md に分ける (#11)
- Coolify の Deploy Webhook と API トークンの形と失敗時の見分け方を書く (#12)


### Fixed

- Coolify の Deploy Webhook を POST で呼び、手動起動もできるようにする (#13)


## [0.2.0] - 2026-09-04


### Added

- X の投稿を Discord へ中継する Bot の初期実装
- Env:set で秘密情報を非表示入力して .env.local に書けるようにする (#2)
- /watch add と remove の結果を公開メッセージで返す (#8)
- /watch remove の補完と、サーバー単位の投稿 URL ドメイン設定を追加する (#9)


### Changed

- README を用途順に再構成し、Discord アプリの設定値とアイコン素材を追加する (#3)
- V0.2.0 のリリース準備 (#10)


### Dependencies

- Update dependency jdx/mise to v2026.9.0 (#6)
- Update zizmor (#7)


### Documentation

- AGENTS.md をコードから読み取れない判断と注意点に絞る (#1)
[0.10.5]: https://github.com/AtefAndrus/ratatoskr/compare/v0.10.4...v0.10.5
[0.10.4]: https://github.com/AtefAndrus/ratatoskr/compare/v0.10.3...v0.10.4
[0.10.3]: https://github.com/AtefAndrus/ratatoskr/compare/v0.10.2...v0.10.3
[0.10.2]: https://github.com/AtefAndrus/ratatoskr/compare/v0.10.1...v0.10.2
[0.10.1]: https://github.com/AtefAndrus/ratatoskr/compare/v0.10.0...v0.10.1
[0.10.0]: https://github.com/AtefAndrus/ratatoskr/compare/v0.9.2...v0.10.0
[0.9.2]: https://github.com/AtefAndrus/ratatoskr/compare/v0.9.1...v0.9.2
[0.9.1]: https://github.com/AtefAndrus/ratatoskr/compare/v0.9.0...v0.9.1
[0.9.0]: https://github.com/AtefAndrus/ratatoskr/compare/v0.8.10...v0.9.0
[0.8.10]: https://github.com/AtefAndrus/ratatoskr/compare/v0.8.9...v0.8.10
[0.8.9]: https://github.com/AtefAndrus/ratatoskr/compare/v0.8.8...v0.8.9
[0.8.8]: https://github.com/AtefAndrus/ratatoskr/compare/v0.8.7...v0.8.8
[0.8.7]: https://github.com/AtefAndrus/ratatoskr/compare/v0.8.6...v0.8.7
[0.8.6]: https://github.com/AtefAndrus/ratatoskr/compare/v0.8.5...v0.8.6
[0.8.5]: https://github.com/AtefAndrus/ratatoskr/compare/v0.8.4...v0.8.5
[0.8.4]: https://github.com/AtefAndrus/ratatoskr/compare/v0.8.3...v0.8.4
[0.8.3]: https://github.com/AtefAndrus/ratatoskr/compare/v0.8.2...v0.8.3
[0.8.2]: https://github.com/AtefAndrus/ratatoskr/compare/v0.8.1...v0.8.2
[0.8.1]: https://github.com/AtefAndrus/ratatoskr/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/AtefAndrus/ratatoskr/compare/v0.7.2...v0.8.0
[0.7.2]: https://github.com/AtefAndrus/ratatoskr/compare/v0.7.1...v0.7.2
[0.7.1]: https://github.com/AtefAndrus/ratatoskr/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/AtefAndrus/ratatoskr/compare/v0.6.1...v0.7.0
[0.6.1]: https://github.com/AtefAndrus/ratatoskr/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/AtefAndrus/ratatoskr/compare/v0.5.1...v0.6.0
[0.5.1]: https://github.com/AtefAndrus/ratatoskr/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/AtefAndrus/ratatoskr/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/AtefAndrus/ratatoskr/compare/v0.3.4...v0.4.0
[0.3.4]: https://github.com/AtefAndrus/ratatoskr/compare/v0.3.3...v0.3.4
[0.3.3]: https://github.com/AtefAndrus/ratatoskr/compare/v0.3.2...v0.3.3
[0.3.2]: https://github.com/AtefAndrus/ratatoskr/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/AtefAndrus/ratatoskr/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/AtefAndrus/ratatoskr/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/AtefAndrus/ratatoskr/compare/v0.2.0...v0.2.1

<!-- generated by git-cliff -->
