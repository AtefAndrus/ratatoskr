------------------------------- MODULE Backlog -------------------------------
(***************************************************************************)
(* 1 つの監視対象のタイムラインを、内部 GraphQL の通常取得と、取得が       *)
(* 途切れた間の投稿の補完で読み、投稿を送信キューへ入れるまで。            *)
(* 投稿は古い順の番号で表し、番号を時刻としても使う。時刻 t の取得は、     *)
(* 1..t の投稿があるときの応答を返す。                                     *)
(*                                                                         *)
(* 動作          対応するコード                                            *)
(*   Post        監視対象が投稿する (コードからは見えない)                 *)
(*   Poll        InternalPollCollector.pollScheduledTarget の、X への要求  *)
(*               を送るまで。補完なら BacklogRepository.acquire、通常取得  *)
(*               なら prepareForStartup を含む                             *)
(*   Succeed     応答の後。recordObservation、enqueueBatch と、同じ        *)
(*               トランザクションの recordLatest か savePage               *)
(*   Fail        X がエラーを返す。補完なら BacklogRepository.stop         *)
(*   ExpireLease lease_until を過ぎる                                      *)
(*   FailSaving  応答の後、キューへの投入が確定しない。観測だけが保存され、*)
(*               enqueueBatch のトランザクションは取り消される。この直後の *)
(*               Crash が、観測を保存した後、キューへ入れる前の停止を表す  *)
(*   Crash       プロセスの停止。応答を待つ要求は捨てられる                *)
(*   Restart     プロセスの起動                                            *)
(*                                                                         *)
(* 含めないもの: 固定投稿、会話のモジュール、判別できないエントリ、        *)
(* Bottom カーソルの欠落と循環、ページ数の上限、投稿の削除、投稿先の追加、 *)
(* Web Push。                                                              *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets, TLC

CONSTANTS
  NumReceivers,  \* この監視対象を担当する受信アカウントの数
  MaxPosts,
  PageSize,      \* 既知の投稿との重なりは 3 件で判定する。3 では境界より古いだけのページと区別できない
  MaxCrashes,
  DUMP,
  MUT_STARTUP_ONLY,    \* 動いている間の途切れを調べず、起動の後だけ補完を始める
  MUT_KEEP_CURSOR,     \* 補完の途中で取得が途切れても、前のカーソルからだけ続ける
  MUT_MOVE_BOUNDARY,   \* 最新のページから補完し直すとき、境界を取得済みの時刻へ進める
  MUT_SAVE_ANY_CURSOR, \* 今のカーソルと違うページの結果でも、補完の進捗を進める
  MUT_BASELINE_NOW,    \* 補完の境界に、取得済みの時刻ではなく起動の時刻を使う
  MUT_SAVE_UNQUEUED,   \* キューへの投入が確定しなくても、DB の取得済みの時刻を進める
  MUT_COVER_UNQUEUED,  \* キューへの投入が確定しなくても、プロセス内の取得済みの時刻を進める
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
  covered,    \* ここまでの投稿は、キューに入ったか、途中の補完が残している (プロセス内)
  saved,      \* covered_until。covered と同じ意味の時刻 (DB)
  state,      \* backlog_progress.state。行が無ければ "none"
  cursor,     \* next_cursor。c なら、次のページは c より古い投稿
  notBefore,  \* not_before
  lease,      \* 有効なリースを持つ受信アカウント。無ければ 0
  backfill,   \* backfillNext にこの対象がある受信アカウント (プロセス内)
  request     \* 応答を待つ要求: <<種類, 時刻, カーソル, not_before>>

vars == <<posted, queued, up, crashes, startup, covered, saved, state, cursor,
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
  /\ startup \in {"none", "awaiting", "done"} /\ covered \in 0..posted /\ saved \in 0..posted
  /\ state \in {"none", "pending", "complete"}
  /\ cursor \in 1..NoCursor /\ notBefore \in 0..posted
  /\ lease \in 0..NumReceivers
  /\ backfill \in [Receivers -> BOOLEAN]
  /\ \A r \in Receivers : request[r][1] \in {"idle", "latest", "older"}

Init ==
  /\ posted = 0 /\ queued = {} /\ up = TRUE /\ crashes = 0
  /\ startup = "none" /\ covered = 0 /\ saved = 0
  /\ state = "none" /\ cursor = NoCursor /\ notBefore = 0 /\ lease = 0
  /\ backfill = [r \in Receivers |-> FALSE]
  /\ request = [r \in Receivers |-> Idle]

Post ==
  /\ posted < MaxPosts
  /\ posted' = posted + 1
  /\ UNCHANGED <<queued, up, crashes, startup, covered, saved, state, cursor, notBefore, lease, backfill, request>>
  /\ Log("Post", 0)

\* 取得した receiver r は、リースを取れたときだけ補完のページを要求する。
CanBackfill(r) == backfill[r] /\ state = "pending" /\ cursor # NoCursor /\ lease \in {0, r}

PollOlder(r) ==
  /\ CanBackfill(r)
  /\ lease' = r
  /\ request' = [request EXCEPT ![r] = <<"older", posted, cursor, notBefore>>]
  /\ UNCHANGED <<startup, covered, state, notBefore>>

\* 完了した補完は、取得済みの時刻を境界にして始め直す。途中の補完は、境界を変えない。
PollLatest(r) ==
  /\ ~CanBackfill(r)
  /\ request' = [request EXCEPT ![r] = <<"latest", posted, 0, 0>>]
  /\ IF startup = "none"
     THEN /\ startup' = "awaiting" /\ covered' = saved
          /\ state' = IF state = "none" THEN "pending" ELSE state
          /\ notBefore' = IF state = "complete"
                          THEN IF MUT_BASELINE_NOW THEN posted ELSE saved
                          ELSE notBefore
     ELSE UNCHANGED <<startup, covered, state, notBefore>>
  /\ UNCHANGED lease

Poll(r) ==
  /\ up /\ request[r] = Idle
  /\ backfill' = [backfill EXCEPT ![r] = FALSE]
  /\ PollOlder(r) \/ PollLatest(r)
  /\ UNCHANGED <<posted, queued, up, crashes, saved, cursor>>
  /\ Log("Poll", r)

Finish(r) == request' = [request EXCEPT ![r] = Idle]
\* 通常取得の後に補完が残っていれば、次の周回で補完する。
PlanBackfill(r) == backfill' = [backfill EXCEPT ![r] = ~MUT_NO_BACKFILL /\ state' = "pending" /\ cursor' # NoCursor]

SucceedLatest(r) ==
  LET at     == request[r][2]
      page   == Page(at + 1)
      \* 最新のページが、取得済みの投稿まで届いたか。
      joined == \E n \in page : n <= covered
      gap    == startup = "done" /\ page # {} /\ ~joined /\ ~MUT_STARTUP_ONLY
      again  == cursor # NoCursor /\ ~MUT_KEEP_CURSOR /\ (gap \/ (startup = "awaiting" /\ ~joined))
      begin  == cursor = NoCursor /\ (gap \/ startup = "awaiting")
  IN
  /\ request[r][1] = "latest"
  /\ queued' = queued \cup page
  /\ saved' = IF at > saved THEN at ELSE saved
  /\ startup' = "done"
  /\ covered' = IF at > covered THEN at ELSE covered
  /\ IF begin \/ again
     THEN state' = "pending" /\ cursor' = Bottom(at + 1) /\ lease' = 0
     ELSE UNCHANGED <<state, cursor, lease>>
  /\ PlanBackfill(r)
  /\ notBefore' = IF (begin /\ gap) \/ (again /\ MUT_MOVE_BOUNDARY) THEN covered ELSE notBefore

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
  /\ UNCHANGED <<startup, covered, saved, notBefore, backfill>>

Succeed(r) ==
  /\ SucceedLatest(r) \/ SucceedOlder(r)
  /\ Finish(r)
  /\ UNCHANGED <<posted, up, crashes>>
  /\ Log("Succeed", r)

Fail(r) ==
  /\ request[r] # Idle /\ Finish(r)
  /\ IF request[r][1] = "older"
     THEN lease' = (IF lease = r THEN 0 ELSE lease) /\ UNCHANGED backfill
     ELSE backfill' = [backfill EXCEPT ![r] = state = "pending" /\ cursor # NoCursor] /\ UNCHANGED lease
  /\ UNCHANGED <<posted, queued, up, crashes, startup, covered, saved, state, cursor, notBefore>>
  /\ Log("Fail", r)

FailSaving(r) ==
  LET at == request[r][2]
  IN
  /\ request[r] # Idle /\ Finish(r)
  /\ saved' = IF MUT_SAVE_UNQUEUED /\ request[r][1] = "latest" /\ at > saved THEN at ELSE saved
  /\ IF MUT_COVER_UNQUEUED /\ request[r][1] = "latest"
     THEN startup' = "done" /\ covered' = IF at > covered THEN at ELSE covered
     ELSE UNCHANGED <<startup, covered>>
  /\ UNCHANGED <<posted, queued, up, crashes, state, cursor, notBefore, lease, backfill>>
  /\ Log("FailSaving", r)

ExpireLease ==
  /\ lease # 0 /\ lease' = 0
  /\ UNCHANGED <<posted, queued, up, crashes, startup, covered, saved, state, cursor, notBefore, backfill, request>>
  /\ Log("ExpireLease", 0)

Stop ==
  /\ up /\ crashes < MaxCrashes /\ crashes' = crashes + 1
  /\ up' = FALSE /\ startup' = "none" /\ covered' = 0
  /\ backfill' = [r \in Receivers |-> FALSE] /\ request' = [r \in Receivers |-> Idle]
  /\ UNCHANGED <<posted, queued, state, cursor, notBefore, lease>>

Crash == Stop /\ UNCHANGED saved /\ Log("Crash", 0)

Restart ==
  /\ ~up /\ up' = TRUE
  /\ UNCHANGED <<posted, queued, crashes, startup, covered, saved, state, cursor, notBefore, lease, backfill, request>>
  /\ Log("Restart", 0)

Next ==
  \/ Post \/ ExpireLease \/ Crash \/ Restart
  \/ \E r \in Receivers : Poll(r) \/ Succeed(r) \/ Fail(r) \/ FailSaving(r)

\* 通常取得も補完の取得も、繰り返せばいつか成功し、周回は続き、止まったプロセスは起動し直される。
Fairness ==
  /\ WF_vars(ExpireLease) /\ WF_vars(Restart)
  /\ \A r \in Receivers : /\ WF_vars(Poll(r))
                           /\ SF_vars(request[r][1] = "latest" /\ Succeed(r))
                           /\ SF_vars(request[r][1] = "older" /\ Succeed(r))

Spec == Init /\ [][Next]_vars /\ Fairness

-----------------------------------------------------------------------------
\* 補完が終わっていれば、取得済みの時刻までの投稿はすべてキューに入っている。
NoGap == (startup = "done" /\ state = "complete") => 1..saved \subseteq queued

\* 途中の補完が残していない投稿は、すべてキューに入っている。
NoGapBeyondCursor ==
  (startup = "done" /\ state = "pending" /\ cursor # NoCursor) =>
    \A n \in 1..saved : n \in queued \/ n < cursor

\* 投稿は、いつかすべてキューに入る。
EventuallyQueued == \A n \in Posts : (posted >= n) ~> (n \in queued)
=============================================================================
