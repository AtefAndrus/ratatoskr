import type { Database } from "bun:sqlite";

import { recentPageSql, type TimePage } from "./recentPage";

export type DeliverySource = "webpush" | "internal_graphql";
export const DELIVERY_STATUSES = ["sent", "failed", "skipped_duplicate"] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];
export type DeliveryQueueState = "pending" | "sending" | "failed" | "sent";

export interface QueueKey {
  id: number;
  routeId: number;
  postId: string;
  queuedAt: string;
}

export interface QueuedDelivery extends QueueKey {
  targetId: number;
  guildId: string;
  channelId: string;
  postUrl: string;
  kindsJson: string;
  postCreatedAt: string;
  source: DeliverySource;
  sourceRecordId: number;
  state: DeliveryQueueState;
  attemptCount: number;
  attemptedAt: string;
}

/** 1 回の送信の結果。 */
export type DeliveryOutcome =
  | { status: "sent"; messageId: string; finishedAt: string }
  | { status: "failed"; error: string; finishedAt: string };

export interface NewQueuedDelivery {
  targetId: number;
  routeId: number;
  postId: string;
  postUrl: string;
  kindsJson: string;
  postCreatedAt: string;
  source: DeliverySource;
  sourceRecordId: number;
  queuedAt: string;
}

export interface DeliveryQueueCounts {
  pending: number;
  sending: number;
  failed: number;
}

export interface DeliveryView {
  id: number;
  source: DeliverySource;
  sourceRecordId: number;
  routeId: number;
  channelId: string;
  targetHandle: string | null;
  attemptedAt: string;
  status: DeliveryStatus;
  discordMessageId: string | null;
  error: string | null;
}

export interface QueueEntryView {
  id: number;
  targetId: number;
  routeId: number;
  postId: string;
  postUrl: string;
  kindsJson: string;
  postCreatedAt: string;
  source: DeliverySource;
  sourceRecordId: number;
  state: DeliveryQueueState;
  attemptCount: number;
  lastAttemptedAt: string | null;
  discordMessageId: string | null;
  lastError: string | null;
  queuedAt: string;
  updatedAt: string;
}

const ATTEMPT_WINDOW_MS = 60 * 60_000;

export interface DeliveryAttemptView {
  id: number;
  source: DeliverySource;
  sourceRecordId: number;
  attemptedAt: string;
  status: DeliveryStatus;
  discordMessageId: string | null;
  error: string | null;
}

/**
 * 行を読んでから書くトランザクションは `immediate()` で始める。読んだ後に別の接続が書いたか書いている途中だと、
 * 書き込みに移るときに `busy_timeout` を待たずに失敗するためである。
 */
export class DeliveryRepository {
  constructor(private readonly db: Database) {}

  enqueueBatch(
    inputs: readonly NewQueuedDelivery[],
    afterEnqueue: (keys: ReadonlyArray<QueueKey | null>) => void,
  ): Array<QueueKey | null> {
    return this.db
      .transaction(() => {
        const keys = inputs.map((input) => this.enqueueWithinTransaction(input));
        afterEnqueue(keys);
        return keys;
      })
      .immediate();
  }

  private enqueueWithinTransaction(input: NewQueuedDelivery): QueueKey | null {
    const existing = this.db
      .query("SELECT state FROM delivery_queue WHERE route_id = $routeId AND post_id = $postId")
      .get({ ...input }) as { state: DeliveryQueueState } | null;
    if (existing?.state === "failed") {
      return this.db
        .query(
          `UPDATE delivery_queue
           SET state = 'pending', source = $source, source_record_id = $sourceRecordId,
               updated_at = $queuedAt
           WHERE route_id = $routeId AND post_id = $postId AND state = 'failed'
           RETURNING id, route_id AS routeId, post_id AS postId, created_at AS queuedAt`,
        )
        .get({ ...input }) as QueueKey;
    }
    if (existing !== null) return null;
    const dedupeKey = `post:${input.postId}`;
    const claim = this.db
      .query(
        "SELECT state FROM delivery_claims WHERE route_id = $routeId AND dedupe_key = $dedupeKey",
      )
      .get({ routeId: input.routeId, dedupeKey }) as { state: "pending" | "sent" } | null;
    const state: DeliveryQueueState = claim?.state === "sent" ? "sent" : "pending";
    if (claim === null) {
      this.db
        .query(
          `INSERT INTO delivery_claims (
             source, source_record_id, route_id, dedupe_key, claimed_at, state
           ) VALUES ($source, $sourceRecordId, $routeId, $dedupeKey, $queuedAt, 'pending')`,
        )
        .run({ ...input, dedupeKey });
    }
    const inserted = this.db
      .query(
        `INSERT INTO delivery_queue (
           target_id, route_id, post_id, post_url, kinds_json, post_created_at,
           source, source_record_id, state, created_at, updated_at
         ) VALUES (
           $targetId, $routeId, $postId, $postUrl, $kindsJson, $postCreatedAt,
           $source, $sourceRecordId, $state, $queuedAt, $queuedAt
         )
         RETURNING id, route_id AS routeId, post_id AS postId, created_at AS queuedAt`,
      )
      .get({ ...input, state }) as QueueKey;
    return state === "sent" ? null : inserted;
  }

  /**
   * 送信していたプロセスが止まったまま残った行を、再試行の対象に戻す。
   * 送信中と、結果の保存を待っている間は updated_at を更新し続けるので、`staleBefore` より後に更新された行には
   * 触れない。同じ DB を開いた別のプロセスが送信している行を、二重に送らないためである。
   */
  recoverAbandoned(staleBefore: string, recoveredAt: string, ownIds: readonly number[]): void {
    this.db
      .query(
        `UPDATE delivery_queue
         SET state = 'pending', sending_started_at = NULL,
             last_error = '前回の送信中にプロセスが停止したため再試行します',
             updated_at = $recoveredAt
         WHERE state = 'sending' AND updated_at < $staleBefore
           AND id NOT IN (SELECT value FROM json_each($ownIds))`,
      )
      .run({ staleBefore, recoveredAt, ownIds: JSON.stringify(ownIds) });
  }

  listReadyKeys(): QueueKey[] {
    return this.db
      .query(
        `SELECT queue.id, queue.route_id AS routeId, queue.post_id AS postId, queue.created_at AS queuedAt
           FROM delivery_queue AS queue
           JOIN routes ON routes.id = queue.route_id
           WHERE queue.state IN ('pending', 'failed') AND routes.enabled = 1
           ORDER BY queue.post_created_at, queue.id`,
      )
      .all() as QueueKey[];
  }

  claimQueued(key: QueueKey, attemptedAt: string): QueuedDelivery | null {
    return this.db
      .transaction(() => {
        const row = this.db
          .query(
            `SELECT queue.id, queue.target_id AS targetId, queue.route_id AS routeId,
                  routes.guild_id AS guildId, routes.channel_id AS channelId,
                  queue.post_id AS postId, queue.post_url AS postUrl,
                  queue.kinds_json AS kindsJson, queue.post_created_at AS postCreatedAt,
                  queue.source, queue.source_record_id AS sourceRecordId,
                  queue.state, queue.attempt_count AS attemptCount,
                  queue.created_at AS queuedAt
           FROM delivery_queue AS queue
           JOIN routes ON routes.id = queue.route_id
           WHERE queue.id = $id AND queue.route_id = $routeId AND queue.post_id = $postId
             AND queue.created_at = $queuedAt AND queue.state IN ('pending', 'failed') AND routes.enabled = 1`,
          )
          .get({ ...key }) as Omit<QueuedDelivery, "attemptedAt"> | null;
        if (row === null) return null;
        const changed = this.db
          .query(
            `UPDATE delivery_queue
           SET state = 'sending', attempt_count = attempt_count + 1,
               sending_started_at = $attemptedAt, last_attempted_at = $attemptedAt,
               last_error = NULL, updated_at = $attemptedAt
           WHERE id = $id AND state IN ('pending', 'failed')`,
          )
          .run({ id: row.id, attemptedAt }).changes;
        return changed === 1
          ? { ...row, state: "sending" as const, attemptCount: row.attemptCount + 1, attemptedAt }
          : null;
      })
      .immediate();
  }

  queueState(routeId: number, postId: string): DeliveryQueueState | null {
    const row = this.db
      .query("SELECT state FROM delivery_queue WHERE route_id = $routeId AND post_id = $postId")
      .get({ routeId, postId }) as { state: DeliveryQueueState } | null;
    return row?.state ?? null;
  }

  /** このプロセスが行をまだ扱っていることを残す。更新が途絶えた行は `recoverAbandoned` が回収する。 */
  touchSending(delivery: QueuedDelivery, touchedAt: string): void {
    this.db
      .query(
        `UPDATE delivery_queue SET updated_at = $touchedAt
         WHERE id = $id AND state = 'sending' AND sending_started_at = $attemptedAt`,
      )
      .run({ id: delivery.id, attemptedAt: delivery.attemptedAt, touchedAt });
  }

  /**
   * 1 回の送信の結果を、送信履歴と送信キューへまとめて保存する。行が無くなっていれば何も残さない。
   * 投稿先を消すと行も消え、SQLite は行の番号を使い回すので、投入した時刻まで同じ行だけに結果を付ける。
   * 失敗は、その回の送信がまだ続いている行だけに付ける。成功は、回収されて次の回に移った行にも付ける。
   * Discord が受理した投稿をもう一度送らないためである。
   */
  recordAttempt(delivery: QueuedDelivery, outcome: DeliveryOutcome): void {
    this.db
      .transaction(() => {
        const row = this.db
          .query(
            `SELECT state, sending_started_at AS sendingStartedAt FROM delivery_queue
             WHERE id = $id AND route_id = $routeId AND post_id = $postId AND created_at = $queuedAt`,
          )
          .get({
            id: delivery.id,
            routeId: delivery.routeId,
            postId: delivery.postId,
            queuedAt: delivery.queuedAt,
          }) as { state: DeliveryQueueState; sendingStartedAt: string | null } | null;
        if (row === null) return;
        this.record({
          source: delivery.source,
          sourceRecordId: delivery.sourceRecordId,
          routeId: delivery.routeId,
          attemptedAt: delivery.attemptedAt,
          status: outcome.status,
          discordMessageId: outcome.status === "sent" ? outcome.messageId : null,
          error: outcome.status === "failed" ? outcome.error : null,
        });
        if (outcome.status === "sent") {
          if (row.state !== "sent") this.markSent(delivery, outcome.messageId, outcome.finishedAt);
          return;
        }
        if (row.sendingStartedAt !== delivery.attemptedAt) return;
        this.db
          .query(
            `UPDATE delivery_queue
             SET state = 'failed', sending_started_at = NULL, last_error = $error,
                 updated_at = $finishedAt
             WHERE id = $id`,
          )
          .run({ id: delivery.id, error: outcome.error, finishedAt: outcome.finishedAt });
      })
      .immediate();
  }

  private markSent(
    delivery: Pick<QueuedDelivery, "id" | "routeId" | "postId">,
    messageId: string,
    sentAt: string,
  ): void {
    this.db
      .query(
        `UPDATE delivery_queue
         SET state = 'sent', sending_started_at = NULL, discord_message_id = $messageId,
             last_error = NULL, updated_at = $sentAt
         WHERE id = $id`,
      )
      .run({ id: delivery.id, messageId, sentAt });
    this.db
      .query(
        "UPDATE delivery_claims SET state = 'sent' WHERE route_id = $routeId AND dedupe_key = $dedupeKey",
      )
      .run({ routeId: delivery.routeId, dedupeKey: `post:${delivery.postId}` });
  }

  /** リポストの行は post_id がリポスト自体の ID で、post_url が元投稿を指すので、URL の末尾でも引く。 */
  listQueueByPostIds(postIds: readonly string[]): QueueEntryView[] {
    return this.db
      .query(
        `SELECT queue.id, queue.target_id AS targetId, queue.route_id AS routeId,
                queue.post_id AS postId, queue.post_url AS postUrl, queue.kinds_json AS kindsJson,
                queue.post_created_at AS postCreatedAt, queue.source,
                queue.source_record_id AS sourceRecordId, queue.state,
                queue.attempt_count AS attemptCount, queue.last_attempted_at AS lastAttemptedAt,
                queue.discord_message_id AS discordMessageId, queue.last_error AS lastError,
                queue.created_at AS queuedAt, queue.updated_at AS updatedAt
         FROM delivery_queue AS queue
         WHERE queue.post_id IN (SELECT value FROM json_each($postIds))
            OR EXISTS (
              SELECT 1 FROM json_each($postIds) AS ids
              WHERE substr(queue.post_url, -length('/status/' || ids.value)) = '/status/' || ids.value
            )
         ORDER BY queue.id`,
      )
      .all({ postIds: JSON.stringify(postIds) }) as QueueEntryView[];
  }

  /**
   * キュー行は再試行のたびに last_error を消し、移行前の送信済み行は discord_message_id を持たないので、送信履歴も添える。
   * 履歴は (source, source_record_id) の索引が無いため attempted_at の索引から時刻範囲で絞る。
   * 範囲を投入から最終更新までにしないのは、失敗し続けた行では範囲が保持期間全体に広がり、同期の SQLite でプロセスを止めるため。
   * 投入直後と最終更新直前の各 1 時間だけを読み、最初の失敗と最後の結果が分かるようにする。
   * 元の通知や観測が保持期間で消えても拾えるよう、キュー行自身の配信元も照合に含める。
   */
  listAttemptsForQueueEntry(
    entry: Pick<
      QueueEntryView,
      "routeId" | "postId" | "source" | "sourceRecordId" | "queuedAt" | "updatedAt"
    >,
    notificationIds: readonly number[],
  ): DeliveryAttemptView[] {
    const queuedMs = Date.parse(entry.queuedAt);
    const updatedMs = Date.parse(entry.updatedAt);
    if (Number.isNaN(queuedMs) || Number.isNaN(updatedMs)) return [];
    const firstEndMs = Math.min(queuedMs + ATTEMPT_WINDOW_MS, updatedMs);
    const windows = [{ from: queuedMs, to: firstEndMs }];
    if (updatedMs > firstEndMs) {
      windows.push({
        from: Math.max(updatedMs - ATTEMPT_WINDOW_MS, firstEndMs + 1),
        to: updatedMs,
      });
    }
    const query = this.db.query(
      `SELECT deliveries.id, deliveries.source, deliveries.source_record_id AS sourceRecordId,
              deliveries.attempted_at AS attemptedAt, deliveries.status,
              deliveries.discord_message_id AS discordMessageId, deliveries.error
       FROM discord_deliveries AS deliveries
       WHERE deliveries.attempted_at BETWEEN $from AND $to
         AND deliveries.route_id = $routeId
         AND (
           (deliveries.source = $source AND deliveries.source_record_id = $sourceRecordId)
           OR (deliveries.source = 'webpush'
             AND deliveries.source_record_id IN (SELECT value FROM json_each($notificationIds)))
           OR (deliveries.source = 'internal_graphql'
             AND deliveries.source_record_id IN (
               SELECT posts.id FROM internal_graphql_observation_posts AS posts
               WHERE posts.post_id = $postId
             ))
         )
       ORDER BY deliveries.id`,
    );
    return windows.flatMap(
      (window) =>
        query.all({
          from: new Date(window.from).toISOString(),
          to: new Date(window.to).toISOString(),
          routeId: entry.routeId,
          source: entry.source,
          sourceRecordId: entry.sourceRecordId,
          notificationIds: JSON.stringify(notificationIds),
          postId: entry.postId,
        }) as DeliveryAttemptView[],
    );
  }

  queueCounts(): DeliveryQueueCounts {
    const rows = this.db
      .query(
        `SELECT state, count(*) AS count
         FROM delivery_queue
         WHERE state IN ('pending', 'sending', 'failed')
         GROUP BY state`,
      )
      .all() as Array<{ state: Exclude<DeliveryQueueState, "sent">; count: number }>;
    const counts: DeliveryQueueCounts = { pending: 0, sending: 0, failed: 0 };
    for (const row of rows) counts[row.state] = row.count;
    return counts;
  }

  record(input: {
    source: DeliverySource;
    sourceRecordId: number;
    routeId: number;
    attemptedAt: string;
    status: DeliveryStatus;
    discordMessageId?: string | null;
    error?: string | null;
  }): number {
    const row = this.db
      .query(
        `INSERT INTO discord_deliveries (
           source, source_record_id, route_id, attempted_at, status, discord_message_id, error
         ) VALUES (
           $source, $sourceRecordId, $routeId, $attemptedAt, $status, $discordMessageId, $error
         )
         RETURNING id`,
      )
      .get({ discordMessageId: null, error: null, ...input }) as { id: number };
    return row.id;
  }

  listRecent(limit: number, status?: DeliveryStatus, page?: TimePage): DeliveryView[] {
    return this.db
      .query(
        recentPageSql(
          `SELECT deliveries.id AS id, deliveries.source, deliveries.source_record_id AS sourceRecordId,
                deliveries.route_id AS routeId, routes.channel_id AS channelId,
                targets.handle AS targetHandle, deliveries.attempted_at AS attemptedAt,
                deliveries.status, deliveries.discord_message_id AS discordMessageId, deliveries.error
         FROM discord_deliveries AS deliveries
         JOIN routes ON routes.id = deliveries.route_id
         LEFT JOIN watch_targets AS targets ON targets.id = routes.target_id
         WHERE ($status IS NULL OR deliveries.status = $status)`,
          "deliveries.attempted_at",
          "deliveries.id",
          "attemptedAt",
          page,
        ),
      )
      .all({ limit, status: status ?? null, ...page }) as DeliveryView[];
  }
}
