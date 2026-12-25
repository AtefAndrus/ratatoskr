import type { Database } from "bun:sqlite";

import { xSnowflakeTimestampMs } from "../../x/snowflake";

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
         progress.not_before AS notBefore, progress.next_cursor AS nextCursor,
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
  // 判別できないエントリがあれば末尾とも古いとも決めない。停止中の投稿かもしれないため。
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
  /** 起動の後、まだ通常取得に成功していない。`until` は、起動の前の最後の正常な通常取得の時刻。 */
  | { phase: "awaiting_latest"; until: string | null }
  /**
   * `until` までの投稿は、取得したか、途中の補完が残している。
   * `ownRegularPostIds` は、`until` の取得で見えた投稿。
   */
  | { phase: "running"; until: string; ownRegularPostIds: readonly string[] };

/** 成功した通常取得のページ。投稿はどちらも監視対象本人のもので、固定投稿を含まない。 */
interface LatestPage {
  fetchedAt: string;
  bottomCursor: string | null;
  ownPostIds: readonly string[];
  /** 会話のモジュールの投稿を除いたもの。 */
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
    const covered = this.findBaseline(targetId, progress.notBefore, now, false);
    this.coverage.set(targetId, { phase: "awaiting_latest", until: covered?.fetchedAt ?? null });
  }

  /** 起動の後の最初の通常取得か、前に取得した所まで届かない通常取得なら、そのページから補完を始める。 */
  recordLatest(targetId: number, page: LatestPage, now: string): void {
    const coverage = this.coverage.get(targetId);
    if (coverage === undefined) return;
    if (coverage.phase === "awaiting_latest") {
      const restart = !reachesBackTo(page, coverage.until);
      this.startFromLatest(targetId, page.bottomCursor, now, restart);
      // 補完し直す位置が分からないだけなので、済みにせず、次の通常取得で決め直す。
      const undecided = restart && page.bottomCursor === null;
      if (undecided && typeof this.get(targetId)?.nextCursor === "string") return;
    } else if (!reachesBackTo(page, coverage.until)) {
      // 判定できないページと、補完を始める位置が分からないページでは `until` を進めず、次の通常取得で決め直す。
      if (page.bottomCursor === null || !startsAfter(page, coverage.until)) return;
      this.moveBoundary(targetId, coverage.until, coverage.ownRegularPostIds, now);
      this.startFromLatest(targetId, page.bottomCursor, now, true);
    } else if (page.fetchedAt < coverage.until) {
      return;
    }
    this.coverage.set(targetId, {
      phase: "running",
      until: page.fetchedAt,
      ownRegularPostIds: page.ownRegularPostIds,
    });
  }

  /**
   * 補完の既知境界にする正常取得を、初回は最も古いもの、2 回目以降はカーソルなしの最も新しいものから選ぶ。
   * 受信アカウントごとに (receiver_id, target_id, fetched_at) の索引を順にたどり、最初に条件を満たした行で止める。
   * target_id と fetched_at だけで全受信アカウントをまとめて引かないのは、使える索引が fetched_at だけになり、
   * 期間内の全対象の観測行を 1 行ずつ表から読んで並べ替えるためで、大きな DB では対象ごとに長くイベントループが止まった。
   */
  private findBaseline(
    targetId: number,
    routeCreatedAt: string,
    now: string,
    earliest: boolean,
  ): { id: number; fetchedAt: string } | null {
    const order = earliest ? "ASC" : "DESC";
    const query = this.db.query(
      `SELECT id, fetched_at AS fetchedAt
       FROM internal_graphql_observations
       WHERE receiver_id = $receiverId AND target_id = $targetId
         AND fetched_at >= $routeCreatedAt AND fetched_at < $now
         AND response_status = 200
         AND ($earliest = 1 OR json_type(variables_json, '$.cursor') IS NULL)
         AND error IS NULL AND parse_error IS NULL
       ORDER BY fetched_at ${order}, id ${order}
       LIMIT 1`,
    );
    const receiverIds = (
      this.db.query("SELECT id FROM receivers ORDER BY id").all() as Array<{ id: number }>
    ).map((row) => row.id);
    let best: { id: number; fetchedAt: string } | null = null;
    for (const receiverId of receiverIds) {
      const candidate = query.get({
        receiverId,
        targetId,
        routeCreatedAt,
        now,
        earliest: earliest ? 1 : 0,
      }) as { id: number; fetchedAt: string } | null;
      if (candidate === null) continue;
      const isBetter =
        best === null ||
        (earliest
          ? candidate.fetchedAt < best.fetchedAt ||
            (candidate.fetchedAt === best.fetchedAt && candidate.id < best.id)
          : candidate.fetchedAt > best.fetchedAt ||
            (candidate.fetchedAt === best.fetchedAt && candidate.id > best.id));
      if (isBetter) best = candidate;
    }
    return best;
  }

  ensure(targetId: number, now = new Date().toISOString()): BacklogProgress | null {
    const route = this.db
      .query("SELECT min(created_at) AS createdAt FROM routes WHERE target_id = $targetId")
      .get({ targetId }) as { createdAt: string | null };
    if (route.createdAt === null) return null;
    const existing = this.get(targetId);
    if (existing?.state === "pending") return existing;
    const baseline = this.findBaseline(targetId, route.createdAt, now, existing === null);
    const knownPostIds =
      baseline === null
        ? []
        : (
            this.db
              .query(
                `SELECT post_id AS postId
                 FROM internal_graphql_observation_posts
                 WHERE observation_id = $observationId AND is_target_author = 1
                 ORDER BY id`,
              )
              .all({ observationId: baseline.id }) as Array<{ postId: string }>
          ).map((row) => row.postId);
    this.db
      .query(
        `INSERT INTO backlog_progress (
           target_id, not_before, known_post_ids_json, created_at, updated_at
         ) VALUES ($targetId, $notBefore, $knownPostIdsJson, $now, $now)
         ON CONFLICT (target_id) DO NOTHING`,
      )
      .run({
        targetId,
        notBefore: baseline?.fetchedAt ?? route.createdAt,
        knownPostIdsJson: JSON.stringify(knownPostIds),
        now,
      });
    if (existing !== null) {
      this.moveBoundary(targetId, baseline?.fetchedAt ?? route.createdAt, knownPostIds, now);
    }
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

/**
 * 会話のモジュールの投稿と他人の投稿は、新しい側のページにも古いものが混ざりうるので数えない。
 * 判定できないときは、届いていないとみなす。補完し直しても、送信済みの投稿は重複排除で送られない。
 */
function reachesBackTo(page: LatestPage, coveredUntil: string | null): boolean {
  if (coveredUntil === null) return false;
  return page.ownRegularPostIds.some((postId) => isPostedBefore(postId, coveredUntil));
}

/** 会話のモジュールの古い投稿は、途切れた後のページにも現れるので、あるうちは途切れたとも決めない。 */
function startsAfter(page: LatestPage, coveredUntil: string): boolean {
  return (
    page.ownPostIds.length > 0 &&
    !page.ownPostIds.some((postId) => isPostedBefore(postId, coveredUntil))
  );
}

function isPostedBefore(postId: string, time: string): boolean {
  const postedAtMs = xSnowflakeTimestampMs(postId);
  return postedAtMs !== null && postedAtMs < new Date(time).getTime();
}

function toProgress(row: RawBacklogProgress): BacklogProgress {
  return {
    targetId: row.targetId,
    targetHandle: row.targetHandle,
    notBefore: row.notBefore,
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
