------------------------------ MODULE Delivery ------------------------------
(***************************************************************************)
(* 1 つの投稿先へ送る 1 つの投稿の、送信キューの行と送信の寿命。           *)
(* 1 行だけを扱う。同じプロセスが 1 件ずつ順に送るので、ほかの行の送信が   *)
(* 終わらない間は取得も回収も遅れるが、行の変わり方はほかの行によらない。  *)
(* 同じ DB を開いた複数のプロセス (デプロイ中の新旧) と、その停止、        *)
(* 結果の保存の失敗、受理されたか分からない送信の失敗を含む。              *)
(*                                                                         *)
(* 動作          対応するコード                                            *)
(*   Enqueue     DeliveryRepository.enqueueBatch                           *)
(*   Claim       DeliveryService.sendReadyIds から claimQueued             *)
(*   Accept      Discord が投稿を受理する (コードからは見えない)           *)
(*   Succeed     sendPostUrl の成功と、直後の recordAttempt                *)
(*   Fail        sendPostUrl の失敗と、直後の recordAttempt                *)
(*   Resave      DeliveryService.saveUnsavedOutcomes                       *)
(*   Lapse       送信中の行の更新が SENDING_STALE_MS を超えて途絶える      *)
(*   Beat        途絶えた後に定期の更新 (touchSending) が動く              *)
(*   Wait        定期の更新が成功し続ける間、行は古くならない              *)
(*   Recover     DeliveryService.drainReady から recoverAbandoned          *)
(*   Crash       結果を保存する前後を問わない、プロセスの停止              *)
(*                                                                         *)
(* 試行は通し番号で表す。コードでは sending_started_at が試行を区別する。  *)
(* 含めないもの: 投稿先の削除と再登録、行の番号の使い回し、種別やメディア  *)
(* の絞り込み、送信の順序、時計の巻き戻し。                                *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets, TLC

CONSTANTS
  NumProcs,      \* 同じ DB を開くプロセスの数
  MaxFaults,     \* 障害 (停止、送信の失敗、保存の失敗、更新の途絶) の回数の上限
  DUMP,          \* TRUE なら、すべての遷移を出力する (コードとの照合に使う)
  MUT_RECOVER_FRESH,     \* 更新が続いている行も回収する
  MUT_RECOVER_OWN,       \* 自分が扱っている行も回収する
  MUT_CLAIM_SENDING,     \* 送信中の行も取得する
  MUT_FAIL_ANY_ATTEMPT,  \* 前の回の失敗を、次の回に移った行にも付ける
  MUT_SENT_SAME_ATTEMPT, \* 成功を、同じ回の行にだけ付ける
  MUT_FORGET_UNSAVED,    \* 保存できなかった結果を捨てる
  MUT_NO_RECOVER         \* 残った送信中の行を回収しない

Procs    == 1..NumProcs
Attempts == 1..(MaxFaults + 1)

VARIABLES
  row,       \* delivery_queue.state。行が無ければ "none"
  token,     \* 行の sending_started_at が指す試行。NULL なら 0
  stale,     \* 送信中の行の updated_at が、回収の境目より古い
  up,        \* プロセスが動いているか
  owner,     \* 試行を始めたプロセス。まだ始めていなければ 0
  phase,     \* 試行の段階
  accepted,  \* Discord が受理した試行
  excused,   \* 二重に送りうると認めている障害に遭った試行
  faults     \* 起きた障害の数

vars == <<row, token, stale, up, owner, phase, accepted, excused, faults>>

Log(name, arg) ==
  ~DUMP \/ PrintT("EDGE " \o ToString(<<vars, name, arg, vars'>>))

Phases == {"unused", "inflight", "unsavedSent", "unsavedFailed", "savedSent", "savedFailed", "lost"}
Unsettled == {"inflight", "unsavedSent", "unsavedFailed"}

Holds(p, a) == a # 0 /\ owner[a] = p /\ phase[a] \in Unsettled
Sending(p)  == \E a \in Attempts : owner[a] = p /\ phase[a] = "inflight"
Fault       == faults < MaxFaults /\ faults' = faults + 1

TypeOK ==
  /\ row \in {"none", "pending", "sending", "failed", "sent"}
  /\ token \in {0} \cup Attempts
  /\ stale \in BOOLEAN
  /\ up \in [Procs -> BOOLEAN]
  /\ owner \in [Attempts -> {0} \cup Procs]
  /\ phase \in [Attempts -> Phases]
  /\ accepted \subseteq Attempts /\ excused \subseteq Attempts
  /\ faults \in 0..MaxFaults
  /\ (row = "sending") = (token # 0)
  /\ stale => row = "sending"

Init ==
  /\ row = "none" /\ token = 0 /\ stale = FALSE
  /\ up = [p \in Procs |-> TRUE]
  /\ owner = [a \in Attempts |-> 0] /\ phase = [a \in Attempts |-> "unused"]
  /\ accepted = {} /\ excused = {} /\ faults = 0

\* 送信の結果を行へ付ける。成功は次の回に移った行にも付け、失敗はその回の行にだけ付ける。
SaveSent(a) ==
  IF MUT_SENT_SAME_ATTEMPT /\ token # a
  THEN UNCHANGED <<row, token, stale>>
  ELSE row' = "sent" /\ token' = 0 /\ stale' = FALSE
SaveFailed(a) ==
  IF token = a \/ (MUT_FAIL_ANY_ATTEMPT /\ row # "sent")
  THEN row' = "failed" /\ token' = 0 /\ stale' = FALSE
  ELSE UNCHANGED <<row, token, stale>>

Enqueue(p) ==
  /\ up[p] /\ row \in {"none", "failed"}
  /\ row' = "pending"
  /\ UNCHANGED <<token, stale, up, owner, phase, accepted, excused, faults>>
  /\ Log("Enqueue", p)

Claim(p) ==
  /\ up[p] /\ ~Sending(p)
  /\ row \in {"pending", "failed"} \cup (IF MUT_CLAIM_SENDING THEN {"sending"} ELSE {})
  /\ \E a \in Attempts :
       /\ phase[a] = "unused" /\ \A b \in Attempts : b < a => phase[b] # "unused"
       /\ row' = "sending" /\ token' = a /\ stale' = FALSE
       /\ owner' = [owner EXCEPT ![a] = p]
       /\ phase' = [phase EXCEPT ![a] = "inflight"]
  /\ UNCHANGED <<up, accepted, excused, faults>>
  /\ Log("Claim", p)

\* 送り出した要求は、プロセスが止まるか失敗とみなした後にも受理されうる。
Accept(a) ==
  /\ phase[a] \in {"inflight", "unsavedFailed", "savedFailed", "lost"} /\ a \notin accepted
  /\ accepted' = accepted \cup {a}
  /\ UNCHANGED <<row, token, stale, up, owner, phase, excused, faults>>
  /\ Log("Accept", a)

Succeed(a) ==
  /\ phase[a] = "inflight" /\ a \in accepted
  /\ SaveSent(a) /\ phase' = [phase EXCEPT ![a] = "savedSent"]
  /\ UNCHANGED <<up, owner, accepted, excused, faults>>
  /\ Log("Succeed", a)

SucceedUnsaved(a) ==
  /\ phase[a] = "inflight" /\ a \in accepted /\ Fault
  /\ phase' = [phase EXCEPT ![a] = IF MUT_FORGET_UNSAVED THEN "lost" ELSE "unsavedSent"]
  /\ UNCHANGED <<row, token, stale, up, owner, accepted, excused>>
  /\ Log("SucceedUnsaved", a)

Fail(a) ==
  /\ phase[a] = "inflight" /\ Fault
  /\ SaveFailed(a) /\ phase' = [phase EXCEPT ![a] = "savedFailed"]
  /\ excused' = excused \cup {a}
  /\ UNCHANGED <<up, owner, accepted>>
  /\ Log("Fail", a)

FailUnsaved(a) ==
  /\ phase[a] = "inflight" /\ faults + 2 <= MaxFaults /\ faults' = faults + 2
  /\ phase' = [phase EXCEPT ![a] = "unsavedFailed"]
  /\ excused' = excused \cup {a}
  /\ UNCHANGED <<row, token, stale, up, owner, accepted>>
  /\ Log("FailUnsaved", a)

\* 1 件の保存に失敗しても次へ進むので、後の試行の結果が先に保存されることもある。
Resave(a) ==
  /\ phase[a] \in {"unsavedSent", "unsavedFailed"}
  /\ IF phase[a] = "unsavedSent" THEN SaveSent(a) ELSE SaveFailed(a)
  /\ phase' = [phase EXCEPT ![a] = IF phase[a] = "unsavedSent" THEN "savedSent" ELSE "savedFailed"]
  /\ UNCHANGED <<up, owner, accepted, excused, faults>>
  /\ Log("Resave", a)

HeldByLiveProcess == token # 0 /\ phase[token] \in Unsettled

Lapse ==
  /\ row = "sending" /\ ~stale /\ stale' = TRUE
  /\ IF HeldByLiveProcess THEN Fault ELSE UNCHANGED faults
  /\ UNCHANGED <<row, token, up, owner, phase, accepted, excused>>
  /\ Log("Lapse", 0)

\* 更新は、行が自分の試行を指しているときだけ成功する。前の回の試行を持つプロセスは、行を新しくしない。
Beat(p) ==
  /\ stale /\ \E a \in Attempts : Holds(p, a)
  /\ stale' = ~Holds(p, token)
  /\ UNCHANGED <<row, token, up, owner, phase, accepted, excused, faults>>
  /\ Log("Beat", p)

Wait(p) ==
  /\ ~stale /\ token # 0 /\ Holds(p, token)
  /\ UNCHANGED vars
  /\ Log("Wait", p)

\* 前の回の試行の結果だけを持つプロセスも、その行を回収しない。
\* 動いているほかのプロセスが扱っている行を回収したときは、更新の途絶のために二重に送りうる。
Recover(p) ==
  /\ up[p] /\ ~Sending(p) /\ row = "sending"
  /\ stale \/ MUT_RECOVER_FRESH
  /\ (\A a \in Attempts : ~Holds(p, a)) \/ MUT_RECOVER_OWN
  /\ ~MUT_NO_RECOVER
  /\ row' = "pending" /\ token' = 0 /\ stale' = FALSE
  /\ excused' = IF stale /\ HeldByLiveProcess /\ owner[token] # p THEN excused \cup {token} ELSE excused
  /\ UNCHANGED <<up, owner, phase, accepted, faults>>
  /\ Log("Recover", p)

Crash(p) ==
  /\ up[p] /\ Fault
  /\ up' = [up EXCEPT ![p] = FALSE]
  /\ excused' = excused \cup {a \in Attempts : Holds(p, a)}
  /\ phase' = [a \in Attempts |-> IF Holds(p, a) THEN "lost" ELSE phase[a]]
  /\ UNCHANGED <<row, token, stale, owner, accepted>>
  /\ Log("Crash", p)

Restart(p) ==
  /\ ~up[p] /\ up' = [up EXCEPT ![p] = TRUE]
  /\ UNCHANGED <<row, token, stale, owner, phase, accepted, excused, faults>>
  /\ Log("Restart", p)

Next ==
  \/ \E p \in Procs : Enqueue(p) \/ Claim(p) \/ Beat(p) \/ Wait(p) \/ Recover(p) \/ Crash(p) \/ Restart(p)
  \/ \E a \in Attempts : Accept(a) \/ Succeed(a) \/ SucceedUnsaved(a) \/ Fail(a) \/ FailUnsaved(a) \/ Resave(a)
  \/ Lapse

\* 送信はいつか終わり、止まったプロセスは起動し直され、再試行の周回は続く。
Fairness ==
  /\ \A p \in Procs : WF_vars(Claim(p)) /\ WF_vars(Recover(p)) /\ WF_vars(Restart(p))
  /\ \A a \in Attempts : WF_vars(phase[a] = "inflight" /\ Accept(a)) /\ WF_vars(Succeed(a)) /\ WF_vars(Resave(a))
  /\ WF_vars(Lapse)

Spec == Init /\ [][Next]_vars /\ Fairness

-----------------------------------------------------------------------------
\* 受理されたか分からなくなった試行と、送信中に回収された試行を除けば、Discord が受理するのは 1 つまでである。
NoUnexcusedDuplicate == Cardinality(accepted \ excused) <= 1

\* 成功を保存した行は、送信済みのまま変わらない。
SavedSuccessIsFinal == (\E a \in Attempts : phase[a] = "savedSent") => row = "sent"

\* キューに入った投稿は、障害が続かなければいつか送信済みになる。
EventuallySent == (row = "pending") ~> (row = "sent")
=============================================================================
