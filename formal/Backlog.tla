------------------------------- MODULE Backlog -------------------------------
(***************************************************************************)
(* 1 つの監視対象のタイムラインを、内部 GraphQL の通常取得と、停止中の     *)
(* 投稿の補完で読み、投稿を送信キューへ入れるまで。                        *)
(* 投稿は古い順の番号で表し、番号を時刻としても使う。時刻 t の取得は、     *)
(* 1..t の投稿があるときの応答を返す。                                     *)
(*                                                                         *)
(* 動作          対応するコード                                            *)
(*   Post        監視対象が投稿する (コードからは見えない)                 *)
(*   Poll        InternalPollCollector.pollScheduledTarget の、X への要求  *)
(*               を送るまで。補完なら BacklogRepository.acquire、通常取得  *)
(*               なら prepareForStartup を含む                             *)
(*   Succeed     応答の後。recordObservation、enqueueBatch と、同じ        *)
(*               トランザクションの startFromLatestOnce か savePage        *)
(*   Fail        X がエラーを返す。補完なら BacklogRepository.stop         *)
(*   ExpireLease lease_until を過ぎる                                      *)
(*   Crash       プロセスの停止。応答を待つ要求は捨てられる                *)
(*   CrashSaving 観測を保存した後、キューへ入れる前の停止                  *)
(*   Restart     プロセスの起動                                            *)
(*                                                                         *)
(* 含めないもの: 固定投稿、判別できないエントリ、Bottom カーソルの欠落と   *)
(* 循環、ページ数の上限、投稿の削除、投稿先の追加、Web Push。              *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets, TLC

CONSTANTS
  NumReceivers,  \* この監視対象を担当する受信アカウントの数
  MaxPosts,
  PageSize,      \* 既知の投稿との重なりは 3 件で判定する。3 では境界より古いだけのページと区別できない
  MaxCrashes,
  SHORT_GAPS,    \* 動いている間は、正常な通常取得の間の投稿が 1 ページに収まる
  CRASH_SAVING,  \* CrashSaving を起こす
  DUMP,
  MUT_KEEP_CURSOR,     \* 補完の途中で起動し直しても、前のカーソルからだけ続ける
  MUT_MOVE_BOUNDARY,   \* 最新のページから補完し直すとき、境界を最後の正常取得へ進める
  MUT_SAVE_ANY_CURSOR, \* 今のカーソルと違うページの結果でも、補完の進捗を進める
  MUT_BASELINE_NOW,    \* 補完の境界に、最後の正常取得ではなく起動の時刻を使う
  MUT_NO_BACKFILL      \* 補完しない

Receivers == 1..NumReceivers
Posts     == 1..MaxPosts
Overlap   == 3
NoCursor  == MaxPosts + 1  \* next_cursor が NULL
Idle      == <<"idle", 0, 0, 0>>

VARIABLES
  posted,     \* 最後の投稿の番号
  queued,     \* 送信キューに入った投稿
  up,         \* プロセスが動いているか
  crashes,
  startup,    \* 起動時の初期化: "none" | "awaiting" | "done" (プロセス内)
  covered,    \* 初期化を始めた時点での、最後の正常な通常取得の時刻 (プロセス内)
  lastOk,     \* 最後の正常な通常取得の時刻 (観測の表)
  state,      \* backlog_progress.state。行が無ければ "none"
  cursor,     \* next_cursor。c なら、次のページは c より古い投稿
  notBefore,  \* not_before
  lease,      \* 有効なリースを持つ受信アカウント。無ければ 0
  backfill,   \* backfillNext にこの対象がある受信アカウント (プロセス内)
  request     \* 応答を待つ要求: <<種類, 時刻, カーソル, not_before>>

vars == <<posted, queued, up, crashes, startup, covered, lastOk, state, cursor,
          notBefore, lease, backfill, request>>

Log(name, arg) == ~DUMP \/ PrintT("EDGE " \o ToString(<<vars, name, arg, vars'>>))

Min(S) == CHOOSE x \in S : \A y \in S : x <= y

\* c より古い投稿の、新しい方から PageSize 件。
Page(c) == {n \in Posts : n < c /\ n + PageSize >= c}
\* 次のページへのカーソル。投稿の無いページは、同じ位置を指す新しいカーソルを返す。
Bottom(c) == IF Page(c) = {} THEN c ELSE Min(Page(c))
\* 境界の取得で見えていた投稿。
Known(t) == {n \in Page(t + 1) : t > 0}

TypeOK ==
  /\ posted \in 0..MaxPosts /\ queued \subseteq 1..posted
  /\ up \in BOOLEAN /\ crashes \in 0..MaxCrashes
  /\ startup \in {"none", "awaiting", "done"} /\ covered \in 0..posted /\ lastOk \in 0..posted
  /\ state \in {"none", "pending", "complete"}
  /\ cursor \in 1..NoCursor /\ notBefore \in 0..posted
  /\ lease \in 0..NumReceivers
  /\ backfill \in [Receivers -> BOOLEAN]
  /\ \A r \in Receivers : request[r][1] \in {"idle", "latest", "older"}

Init ==
  /\ posted = 0 /\ queued = {} /\ up = TRUE /\ crashes = 0
  /\ startup = "none" /\ covered = 0 /\ lastOk = 0
  /\ state = "none" /\ cursor = NoCursor /\ notBefore = 0 /\ lease = 0
  /\ backfill = [r \in Receivers |-> FALSE]
  /\ request = [r \in Receivers |-> Idle]

\* 起動してから最初に成功する通常取得より前は、間がいくら空いても補完が埋める。
GapIsShort ==
  /\ startup = "done" => posted < lastOk + PageSize
  /\ startup = "awaiting" => \A r \in Receivers : request[r][1] = "latest" => posted < request[r][2] + PageSize

Post ==
  /\ posted < MaxPosts
  /\ SHORT_GAPS => GapIsShort
  /\ posted' = posted + 1
  /\ UNCHANGED <<queued, up, crashes, startup, covered, lastOk, state, cursor, notBefore, lease, backfill, request>>
  /\ Log("Post", 0)

\* 取得した receiver r は、リースを取れたときだけ補完のページを要求する。
CanBackfill(r) == backfill[r] /\ state = "pending" /\ cursor # NoCursor /\ lease \in {0, r}

PollOlder(r) ==
  /\ CanBackfill(r)
  /\ lease' = r
  /\ request' = [request EXCEPT ![r] = <<"older", posted, cursor, notBefore>>]
  /\ UNCHANGED <<startup, covered, state, notBefore>>

\* 完了した補完は、最後の正常取得を境界にして始め直す。途中の補完は、境界を変えない。
PollLatest(r) ==
  /\ ~CanBackfill(r)
  /\ request' = [request EXCEPT ![r] = <<"latest", posted, 0, 0>>]
  /\ IF startup = "none"
     THEN /\ startup' = "awaiting" /\ covered' = lastOk
          /\ state' = IF state = "none" THEN "pending" ELSE state
          /\ notBefore' = IF state = "complete"
                          THEN IF MUT_BASELINE_NOW THEN posted ELSE lastOk
                          ELSE notBefore
     ELSE UNCHANGED <<startup, covered, state, notBefore>>
  /\ UNCHANGED lease

Poll(r) ==
  /\ up /\ request[r] = Idle
  /\ backfill' = [backfill EXCEPT ![r] = FALSE]
  /\ PollOlder(r) \/ PollLatest(r)
  /\ UNCHANGED <<posted, queued, up, crashes, lastOk, cursor>>
  /\ Log("Poll", r)

Finish(r) == request' = [request EXCEPT ![r] = Idle]
\* 通常取得の後に補完が残っていれば、次の周回で補完する。
PlanBackfill(r) == backfill' = [backfill EXCEPT ![r] = ~MUT_NO_BACKFILL /\ state' = "pending" /\ cursor' # NoCursor]

SucceedLatest(r) ==
  LET at     == request[r][2]
      page   == Page(at + 1)
      \* 最新のページが、起動前の最後の正常取得より古い投稿まで届いたか。
      joined == \E n \in page : n <= covered
      again  == startup = "awaiting" /\ cursor # NoCursor /\ ~joined /\ ~MUT_KEEP_CURSOR
  IN
  /\ request[r][1] = "latest"
  /\ queued' = queued \cup page
  /\ lastOk' = IF at > lastOk THEN at ELSE lastOk
  /\ IF startup = "awaiting"
     THEN /\ startup' = "done"
          /\ IF cursor = NoCursor \/ again
             THEN state' = "pending" /\ cursor' = Bottom(at + 1) /\ lease' = 0
             ELSE UNCHANGED <<state, cursor, lease>>
     ELSE UNCHANGED <<startup, state, cursor, lease>>
  /\ PlanBackfill(r)
  /\ notBefore' = IF again /\ MUT_MOVE_BOUNDARY THEN covered ELSE notBefore

SucceedOlder(r) ==
  LET from  == request[r][3]
      page  == Page(from)
      ended == \/ Cardinality(page \cap Known(notBefore)) >= Overlap
               \/ \A n \in page : n <= notBefore
  IN
  /\ request[r][1] = "older"
  /\ queued' = queued \cup {n \in page : n > request[r][4]}
  /\ IF state = "pending" /\ (cursor = from \/ MUT_SAVE_ANY_CURSOR)
     THEN /\ state' = IF ended THEN "complete" ELSE "pending"
          /\ cursor' = IF ended THEN NoCursor ELSE Bottom(from)
          /\ lease' = 0
     ELSE UNCHANGED <<state, cursor, lease>>
  /\ UNCHANGED <<startup, lastOk, notBefore, backfill>>

Succeed(r) ==
  /\ SucceedLatest(r) \/ SucceedOlder(r)
  /\ Finish(r)
  /\ UNCHANGED <<posted, up, crashes, covered>>
  /\ Log("Succeed", r)

Fail(r) ==
  /\ request[r] # Idle /\ Finish(r)
  /\ IF request[r][1] = "older"
     THEN lease' = (IF lease = r THEN 0 ELSE lease) /\ UNCHANGED backfill
     ELSE backfill' = [backfill EXCEPT ![r] = state = "pending" /\ cursor # NoCursor] /\ UNCHANGED lease
  /\ UNCHANGED <<posted, queued, up, crashes, startup, covered, lastOk, state, cursor, notBefore>>
  /\ Log("Fail", r)

ExpireLease ==
  /\ lease # 0 /\ lease' = 0
  /\ UNCHANGED <<posted, queued, up, crashes, startup, covered, lastOk, state, cursor, notBefore, backfill, request>>
  /\ Log("ExpireLease", 0)

Stop ==
  /\ up /\ crashes < MaxCrashes /\ crashes' = crashes + 1
  /\ up' = FALSE /\ startup' = "none" /\ covered' = 0
  /\ backfill' = [r \in Receivers |-> FALSE] /\ request' = [r \in Receivers |-> Idle]
  /\ UNCHANGED <<posted, queued, state, cursor, notBefore, lease>>

Crash == Stop /\ UNCHANGED lastOk /\ Log("Crash", 0)

CrashSaving(r) ==
  /\ CRASH_SAVING /\ request[r][1] = "latest" /\ request[r][2] > lastOk
  /\ Stop /\ lastOk' = request[r][2]
  /\ Log("CrashSaving", r)

Restart ==
  /\ ~up /\ up' = TRUE
  /\ UNCHANGED <<posted, queued, crashes, startup, covered, lastOk, state, cursor, notBefore, lease, backfill, request>>
  /\ Log("Restart", 0)

Next ==
  \/ Post \/ ExpireLease \/ Crash \/ Restart
  \/ \E r \in Receivers : Poll(r) \/ Succeed(r) \/ Fail(r) \/ CrashSaving(r)

\* 通常取得も補完の取得も、繰り返せばいつか成功し、周回は続き、止まったプロセスは起動し直される。
Fairness ==
  /\ WF_vars(ExpireLease) /\ WF_vars(Restart)
  /\ \A r \in Receivers : /\ WF_vars(Poll(r))
                           /\ SF_vars(request[r][1] = "latest" /\ Succeed(r))
                           /\ SF_vars(request[r][1] = "older" /\ Succeed(r))

Spec == Init /\ [][Next]_vars /\ Fairness

-----------------------------------------------------------------------------
\* 補完が終わっていれば、最後の正常取得までの投稿はすべてキューに入っている。
NoGap == (startup = "done" /\ state = "complete") => 1..lastOk \subseteq queued

\* 途中の補完が残していない投稿は、すべてキューに入っている。
NoGapBeyondCursor ==
  (startup = "done" /\ state = "pending" /\ cursor # NoCursor) =>
    \A n \in 1..lastOk : n \in queued \/ n < cursor

\* 投稿は、いつかすべてキューに入る。
EventuallyQueued == \A n \in Posts : (posted >= n) ~> (n \in queued)
=============================================================================
