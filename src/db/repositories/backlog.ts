import type { Database } from "bun:sqlite";

export type BacklogState = "pending" | "complete";

/**
 * 上限は、X が返す履歴を末尾までたどり切るのに要したページ数に余裕を持たせた値である。
 * 終端の判定が X の応答の変化で効かなくなっても、補完が通常取得の枠を使い続けないよう上限を置く。
 */
export const BACKLOG_PAGE_LIMIT = 400;

export interface BacklogProgress {
  targetId: number;
  targetHandle: string;
  notBefore: string;
  /**
   * この時刻までの投稿は、送信キューに入ったか、途中の補完が残している。通常取得にまだ成功していなければ null。
   * 観測の表の最後の正常取得で代えないのは、観測だけが保存され、投稿がキューに入っていないことがあるため。
   */
  coveredUntil: string | null;
  nextCursor: string | null;
  state: BacklogState;
  knownPostIds: string[];
  seenCursors: string[];
  pagesFetched: number;
  lastStopReason: string | null;
  leaseReceiverId: number | null;
  leaseUntil: string | null;
  updatedAt: string;
}

interface RawBacklogProgress {
  targetId: number;
  targetHandle: string;
  notBefore: string;
  coveredUntil: string | null;
  nextCursor: string | null;
  state: BacklogState;
  knownPostIdsJson: string;
  seenCursorsJson: string;
  pagesFetched: number;
  lastStopReason: string | null;
  leaseReceiverId: number | null;
  leaseUntil: string | null;
  updatedAt: string;
}

const SELECT_PROGRESS = `
  SELECT progress.target_id AS targetId, targets.handle AS targetHandle,
         progress.not_before AS notBefore, progress.covered_until AS coveredUntil,
         progress.next_cursor AS nextCursor,
         progress.state, progress.known_post_ids_json AS knownPostIdsJson,
         progress.seen_cursors_json AS seenCursorsJson,
         progress.pages_fetched AS pagesFetched, progress.last_stop_reason AS lastStopReason,
         progress.lease_receiver_id AS leaseReceiverId, progress.lease_until AS leaseUntil,
         progress.updated_at AS updatedAt
  FROM backlog_progress AS progress
  JOIN watch_targets AS targets ON targets.id = progress.target_id
`;

/** 補完で取得した 1 ページ。 */
interface BacklogPage {
  requestedCursor: string;
  bottomCursor: string | null;
  regularPostIds: readonly string[];
  /** 固定投稿以外の投稿枠の投稿時刻 (Snowflake から復元)。復元できない枠は null。 */
  unpinnedPostTimesMs: ReadonlyArray<number | null>;
  hasUnknownEntries: boolean;
}

/** 補完を続けるなら "page_saved"、終えるならその理由を返す。上の条件ほど優先する。 */
function classifyBacklogPage(progress: BacklogProgress, page: BacklogPage): string {
  const known = new Set(progress.knownPostIds);
  if (page.regularPostIds.filter((postId) => known.has(postId)).length >= 3) {
    return "known_posts_overlap";
  }
  if (page.bottomCursor === null) return "bottom_cursor_missing";
  if (
    page.bottomCursor === page.requestedCursor ||
    progress.seenCursors.includes(page.bottomCursor)
  ) {
    return "cursor_cycle";
  }
  // 履歴の末尾で X は固定投稿だけのページと、数値を 1 ずつ変えた Bottom カーソルを返し続ける。
  // カーソルの一致では循環を検出できないため、ページの中身で終端を判定する。
  // 判別できないエントリがあれば末尾とも古いとも決めない。取得が途切れた間の投稿かもしれないため。
  if (!page.hasUnknownEntries) {
    if (page.unpinnedPostTimesMs.length === 0) return "timeline_exhausted";
    const notBeforeMs = new Date(progress.notBefore).getTime();
    if (page.unpinnedPostTimesMs.every((timeMs) => timeMs !== null && timeMs < notBeforeMs)) {
      return "not_before_reached";
    }
  }
  return progress.pagesFetched + 1 >= BACKLOG_PAGE_LIMIT ? "page_limit_reached" : "page_saved";
}

/** プロセス内で、どこまで取得したかを対象ごとに持つ。 */
type Coverage =
  /** 起動の後、まだ通常取得に成功していない。`until` は、起動の前に保存した `coveredUntil`。 */
  | { phase: "awaiting_latest"; until: string | null }
  /**
   * `until` までの投稿は、取得したか、途中の補完が残している。
   * `ownRegularPostIds` は、`until` の取得で見えた投稿。
   */
  | { phase: "running"; until: string; ownRegularPostIds: readonly string[] };

/** 成功した通常取得のページ。 */
interface LatestPage {
  fetchedAt: string;
  bottomCursor: string | null;
  /** このページが、監視対象本人の投稿をどの時刻までさかのぼって含むか。本人の投稿が無ければ null。 */
  reachesBackToMs: number | null;
  /** 監視対象本人の投稿。固定投稿と会話のモジュールの投稿を除く。 */
  ownRegularPostIds: readonly string[];
}

export class BacklogRepository {
  private readonly coverage = new Map<number, Coverage>();

  constructor(private readonly db: Database) {}

  /** 起動の後、対象ごとに 1 回だけ補完の境界を決める。同じプロセス内の collector 群で共有する。 */
  prepareForStartup(targetId: number): void {
    if (this.get(targetId) === null) this.coverage.delete(targetId);
    if (this.coverage.has(targetId)) return;
    const now = new Date().toISOString();
    const progress = this.ensure(targetId, now);
    if (progress === null) return;
    this.coverage.set(targetId, { phase: "awaiting_latest", until: progress.coveredUntil });
  }

  /**
   * 起動の後の最初の通常取得か、前に取得した所まで届かない通常取得なら、そのページから補完を始める。
   * 投稿をキューに入れるのと同じトランザクションの中で呼び、返した関数を、確定した後に呼ぶ。
   * プロセス内の記録を先に進めると、確定に失敗したときに、キューに無い投稿まで取得済みとみなす。
   */
  recordLatest(targetId: number, page: LatestPage, now: string): (() => void) | null {
    const coverage = this.coverage.get(targetId);
    if (coverage === undefined) return null;
    // 本人の投稿が無いページでは、届いていないとみなす。補完し直しても、送信済みの投稿は重複排除で送られない。
    const joined =
      coverage.until !== null &&
      page.reachesBackToMs !== null &&
      page.reachesBackToMs < new Date(coverage.until).getTime();
    if (coverage.phase === "awaiting_latest") {
      const restart = !joined;
      this.startFromLatest(targetId, page.bottomCursor, now, restart);
      // 補完し直す位置が分からないだけなので、済みにせず、次の通常取得で決め直す。
      const undecided = restart && page.bottomCursor === null;
      if (undecided && typeof this.get(targetId)?.nextCursor === "string") return null;
    } else if (!joined) {
      // 本人の投稿が無いページと、補完を始める位置が分からないページでは `until` を進めず、次の通常取得で決め直す。
      // 投稿が無い監視対象で補完を始めると、通常取得のたびに繰り返す。
      if (page.bottomCursor === null || page.reachesBackToMs === null) return null;
      this.moveBoundary(targetId, coverage.until, coverage.ownRegularPostIds, now);
      this.startFromLatest(targetId, page.bottomCursor, now, true);
    } else if (page.fetchedAt < coverage.until) {
      return null;
    }
    // updated_at は、補完が最後に動いた時刻として読めるように、通常取得のたびには進めない。
    this.db
      .query(
        `UPDATE backlog_progress SET covered_until = $until
         WHERE target_id = $targetId AND (covered_until IS NULL OR covered_until < $until)`,
      )
      .run({ targetId, until: page.fetchedAt });
    return () => {
      this.coverage.set(targetId, {
        phase: "running",
        until: page.fetchedAt,
        ownRegularPostIds: page.ownRegularPostIds,
      });
    };
  }

  /**
   * 補完の進捗がまだ無い対象の境界にする、最も古い正常取得。
   * 受信アカウントごとに (receiver_id, target_id, fetched_at) の索引を順にたどり、最初に条件を満たした行で止める。
   * target_id と fetched_at だけで全受信アカウントをまとめて引かないのは、使える索引が fetched_at だけになり、
   * 期間内の全対象の観測行を 1 行ずつ表から読んで並べ替えるためで、大きな DB では対象ごとに長くイベントループが止まった。
   */
  private findEarliestFetch(targetId: number, routeCreatedAt: string, now: string): string | null {
    const row = this.db
      .query(
        `SELECT min((
           SELECT fetched_at
           FROM internal_graphql_observations
           WHERE receiver_id = receivers.id AND target_id = $targetId
             AND fetched_at >= $routeCreatedAt AND fetched_at < $now
             AND response_status = 200 AND error IS NULL AND parse_error IS NULL
           ORDER BY fetched_at
           LIMIT 1
         )) AS fetchedAt
         FROM receivers`,
      )
      .get({ targetId, routeCreatedAt, now }) as { fetchedAt: string | null };
    return row.fetchedAt;
  }

  /** その時刻の正常取得で見えた、監視対象本人の投稿。保持期間の整理などで観測が消えていれば空になる。 */
  private postIdsSeenAt(targetId: number, fetchedAt: string): string[] {
    return (
      this.db
        .query(
          `SELECT DISTINCT posts.post_id AS postId
           FROM internal_graphql_observations AS observations
           JOIN internal_graphql_observation_posts AS posts ON posts.observation_id = observations.id
           WHERE observations.fetched_at = $fetchedAt AND observations.target_id = $targetId
             AND observations.response_status = 200
             AND observations.error IS NULL AND observations.parse_error IS NULL
             AND posts.is_target_author = 1
           ORDER BY posts.id`,
        )
        .all({ targetId, fetchedAt }) as Array<{ postId: string }>
    ).map((row) => row.postId);
  }

  ensure(targetId: number, now = new Date().toISOString()): BacklogProgress | null {
    const route = this.db
      .query("SELECT min(created_at) AS createdAt FROM routes WHERE target_id = $targetId")
      .get({ targetId }) as { createdAt: string | null };
    if (route.createdAt === null) return null;
    const existing = this.get(targetId);
    if (existing?.state === "pending") return existing;
    const covered =
      existing === null
        ? this.findEarliestFetch(targetId, route.createdAt, now)
        : existing.coveredUntil;
    // 古い投稿先だけを外すと、残りの投稿先の登録が、取得した所より後になることがある。
    const notBefore = covered !== null && covered > route.createdAt ? covered : route.createdAt;
    const knownPostIds = this.postIdsSeenAt(targetId, notBefore);
    if (existing !== null) {
      this.moveBoundary(targetId, notBefore, knownPostIds, now);
      return this.get(targetId);
    }
    this.db
      .query(
        `INSERT INTO backlog_progress (
           target_id, not_before, known_post_ids_json, created_at, updated_at
         ) VALUES ($targetId, $notBefore, $knownPostIdsJson, $now, $now)
         ON CONFLICT (target_id) DO NOTHING`,
      )
      .run({ targetId, notBefore, knownPostIdsJson: JSON.stringify(knownPostIds), now });
    return this.get(targetId);
  }

  /** 途中の補完の境界は動かさない。動かすと、前の境界までに残っている投稿が補完されなくなる。 */
  private moveBoundary(
    targetId: number,
    notBefore: string,
    knownPostIds: readonly string[],
    now: string,
  ): void {
    this.db
      .query(
        `UPDATE backlog_progress
         SET not_before = $notBefore, known_post_ids_json = $knownPostIdsJson,
             seen_cursors_json = '[]', pages_fetched = 0, last_stop_reason = NULL,
             lease_receiver_id = NULL, lease_until = NULL, updated_at = $now
         WHERE target_id = $targetId AND state = 'complete'`,
      )
      .run({ targetId, notBefore, knownPostIdsJson: JSON.stringify(knownPostIds), now });
  }

  get(targetId: number): BacklogProgress | null {
    const row = this.db
      .query(`${SELECT_PROGRESS} WHERE progress.target_id = $targetId`)
      .get({ targetId }) as RawBacklogProgress | null;
    return row === null ? null : toProgress(row);
  }

  list(): BacklogProgress[] {
    return (
      this.db.query(`${SELECT_PROGRESS} ORDER BY progress.target_id`).all() as RawBacklogProgress[]
    ).map(toProgress);
  }

  /**
   * 途中の補完があれば、そのカーソルから続ける。
   * `restart` は、そのカーソルより新しい側に取得していない投稿が残るときに渡し、最新のページから補完し直す。
   * 境界 (`not_before`) は変えないので、前のカーソルの先に残っていた投稿もたどり直して拾う。
   * 前にたどった範囲で絞り込みに落ちた投稿は記録が無いので、その間に絞り込みを緩めていれば、今の設定で送られる。
   */
  startFromLatest(
    targetId: number,
    bottomCursor: string | null,
    now: string,
    restart = false,
  ): void {
    this.db
      .query(
        `UPDATE backlog_progress
         SET next_cursor = $bottomCursor, seen_cursors_json = '[]', pages_fetched = 0,
             lease_receiver_id = NULL, lease_until = NULL,
             state = CASE WHEN $bottomCursor IS NULL THEN 'complete' ELSE 'pending' END,
             last_stop_reason = CASE WHEN $bottomCursor IS NULL THEN 'bottom_cursor_missing' ELSE 'page_saved' END,
             updated_at = $now
         WHERE target_id = $targetId
           AND (next_cursor IS NULL OR ($restart = 1 AND $bottomCursor IS NOT NULL))`,
      )
      .run({ targetId, bottomCursor, now, restart: restart ? 1 : 0 });
  }

  acquire(
    targetId: number,
    receiverId: number,
    now: string,
    leaseUntil: string,
  ): BacklogProgress | null {
    return this.db.transaction(() => {
      const changed = this.db
        .query(
          `UPDATE backlog_progress
           SET lease_receiver_id = $receiverId, lease_until = $leaseUntil, updated_at = $now
           WHERE target_id = $targetId AND state = 'pending' AND next_cursor IS NOT NULL
             AND (lease_until IS NULL OR lease_until <= $now OR lease_receiver_id = $receiverId)`,
        )
        .run({ targetId, receiverId, now, leaseUntil }).changes;
      return changed === 1 ? this.get(targetId) : null;
    })();
  }

  savePage(input: BacklogPage & { targetId: number; receiverId: number; now: string }): void {
    const progress = this.get(input.targetId);
    // リース所有者だけで絞ると、期限切れ後に同じカーソルを保存した先行取得の進捗を捨ててしまう。
    if (
      progress === null ||
      progress.state !== "pending" ||
      progress.nextCursor !== input.requestedCursor
    ) {
      return;
    }
    const reason = classifyBacklogPage(progress, input);
    const complete = reason !== "page_saved";
    this.db
      .query(
        `UPDATE backlog_progress
         SET next_cursor = $nextCursor, state = $state, seen_cursors_json = $seenCursorsJson,
             pages_fetched = pages_fetched + 1, last_stop_reason = $reason,
             lease_receiver_id = NULL, lease_until = NULL, updated_at = $now
         WHERE target_id = $targetId AND state = 'pending' AND next_cursor = $requestedCursor`,
      )
      .run({
        targetId: input.targetId,
        requestedCursor: input.requestedCursor,
        nextCursor: complete ? null : input.bottomCursor,
        state: complete ? "complete" : "pending",
        seenCursorsJson: JSON.stringify([
          ...new Set([...progress.seenCursors, input.requestedCursor]),
        ]),
        reason,
        now: input.now,
      });
  }

  stop(targetId: number, receiverId: number, reason: string, now: string): void {
    this.db
      .query(
        `UPDATE backlog_progress
         SET last_stop_reason = $reason, lease_receiver_id = NULL, lease_until = NULL, updated_at = $now
         WHERE target_id = $targetId AND lease_receiver_id = $receiverId`,
      )
      .run({ targetId, receiverId, reason, now });
  }
}

function toProgress(row: RawBacklogProgress): BacklogProgress {
  return {
    targetId: row.targetId,
    targetHandle: row.targetHandle,
    notBefore: row.notBefore,
    coveredUntil: row.coveredUntil,
    nextCursor: row.nextCursor,
    state: row.state,
    knownPostIds: parseStringArray(row.knownPostIdsJson),
    seenCursors: parseStringArray(row.seenCursorsJson),
    pagesFetched: row.pagesFetched,
    lastStopReason: row.lastStopReason,
    leaseReceiverId: row.leaseReceiverId,
    leaseUntil: row.leaseUntil,
    updatedAt: row.updatedAt,
  };
}

function parseStringArray(value: string): string[] {
  const parsed = JSON.parse(value) as unknown;
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) {
    throw new Error("補完進捗の配列が不正です");
  }
  return parsed;
}
