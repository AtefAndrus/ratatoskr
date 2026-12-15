import type { Database } from "bun:sqlite";

import { recoverTransactionVerification } from "../../x/clientTransactionId";
import { recentPageSql, type TimePage } from "./recentPage";

export const OBSERVATION_ERROR_PREDICATE =
  "error IS NOT NULL OR parse_error IS NOT NULL OR response_status IS NULL OR response_status != 200";

/**
 * 受信アカウントと監視対象の組がその投稿を前に観測したかは、まず投稿 ID の索引から新しい順に
 * 観測を、一致の有無にかかわらず最大この件数まで読んで決める。初めて見る投稿は 0 件で終わり、
 * 組が毎周回見ている投稿は、組の前回の観測からほかの組の観測がこの件数未満ならこの範囲に組の観測が入る
 * (それ以上なら次の経路に進み、修正前の引き方の重さにこの段の分が加わる)。組の観測からたどるだけにしないのは、
 * 運用を続けると 1 組の観測は膨大な件数になり、初めて見る投稿や新しい投稿ではその全件を、
 * 取得 1 回につき投稿の数だけたどるためである。古い順にしないのは、ほかの受信アカウントが長く見てきた投稿では、
 * 後から担当した受信アカウントの観測がこの範囲に入らず、既知の投稿でも毎回次の経路に進むため。
 */
export const RECENT_SIGHTING_LIMIT = 200;

export const RECENT_SIGHTINGS_SQL = `SELECT count(*) AS sightings,
    coalesce(max(observations.receiver_id = $receiverId AND observations.target_id = $targetId), 0) AS seen
  FROM (
    SELECT observation_id FROM internal_graphql_observation_posts
    WHERE post_id = $postId
    ORDER BY observation_id DESC
    LIMIT $limit
  ) AS recent
  LEFT JOIN internal_graphql_observations AS observations ON observations.id = recent.observation_id`;

/**
 * 直近の観測に組が無く、件数が上限に届いたときだけ組の観測からたどる。
 * 会話の文脈として多くの対象に出る投稿を新しく担当した組が見る場合などで、投稿 ID からだけたどると
 * ほかの組の観測を全件読むことになる。CROSS JOIN で組の観測を先に引く順に固定し、この経路の重さを組の観測の件数で抑える。
 */
export const HAS_SEEN_BY_PAIR_SQL = `SELECT 1
  FROM internal_graphql_observations AS observations
  CROSS JOIN internal_graphql_observation_posts AS posts
    ON posts.observation_id = observations.id AND posts.post_id = $postId
  WHERE observations.receiver_id = $receiverId
    AND observations.target_id = $targetId
  LIMIT 1`;

export interface NewObservation {
  receiverId: number;
  targetId: number;
  fetchedAt: string;
  completedAt: string;
  queryId: string;
  endpoint: string;
  variablesJson: string;
  featuresJson: string;
  transactionId: string | null;
  responseStatus: number | null;
  responseText: string | null;
  rateLimitLimit: number | null;
  rateLimitRemaining: number | null;
  rateLimitResetAt: string | null;
  error: string | null;
  parseError: string | null;
}

export interface NewObservationPost {
  postId: string;
  createdAt: string | null;
  authorUserId: string | null;
  authorHandle: string | null;
  typesJson: string;
  referencedPostIdsJson: string;
  referencedAuthorHandle: string | null;
  /** 添付メディアの種別を並べた JSON。判定できなかった投稿は null。 */
  mediaTypesJson: string | null;
  rawResultJson: string;
  isTargetAuthor: number;
}

export interface NewTargetPost {
  id: number;
  postId: string;
  createdAt: string | null;
  authorHandle: string | null;
  typesJson: string;
  referencedPostIdsJson: string;
  referencedAuthorHandle: string | null;
  mediaTypesJson: string | null;
  /** 同じ受信アカウントがこの対象の取得で初めて見た投稿か。 */
  isNew: boolean;
}

export interface ObservationView {
  id: number;
  receiverId: number;
  receiverLabel: string;
  targetId: number;
  targetHandle: string;
  fetchedAt: string;
  completedAt: string;
  queryId: string;
  responseStatus: number | null;
  transactionVerification: string | null;
  hasResponseText: number;
  rateLimitLimit: number | null;
  rateLimitRemaining: number | null;
  rateLimitResetAt: string | null;
  error: string | null;
  parseError: string | null;
  postCount: number;
  targetPostCount: number;
  newPostCount: number;
}

export interface PostSightingView {
  id: number;
  observationId: number;
  postId: string;
  receiverLabel: string;
  targetHandle: string;
  fetchedAt: string;
  createdAt: string | null;
  authorHandle: string | null;
  typesJson: string;
  referencedPostIdsJson: string;
  mediaTypesJson: string | null;
  isNew: number;
  isTargetAuthor: number;
}

export class InternalGraphqlRepository {
  constructor(private readonly db: Database) {}

  recordObservation(
    observation: NewObservation,
    posts: readonly NewObservationPost[],
  ): {
    observationId: number;
    newPostCount: number;
    postCount: number;
    targetPostCount: number;
    newTargetPosts: NewTargetPost[];
    targetPosts: NewTargetPost[];
  } {
    const insertObservation = this.db.query(
      `INSERT INTO internal_graphql_observations (
         receiver_id, target_id, fetched_at, completed_at, query_id, endpoint,
         variables_json, features_json, transaction_id, response_status,
         response_text, rate_limit_limit, rate_limit_remaining,
         rate_limit_reset_at, error, parse_error
       ) VALUES (
         $receiverId, $targetId, $fetchedAt, $completedAt, $queryId, $endpoint,
         $variablesJson, $featuresJson, $transactionId, $responseStatus,
         $responseText, $rateLimitLimit, $rateLimitRemaining,
         $rateLimitResetAt, $error, $parseError
       )
       RETURNING id`,
    );
    // 初出判定は受信アカウントと監視対象の組ごとに行う。
    // 受信アカウントを追加した直後に過去投稿を「新規」と誤判定しても、
    // 配信側の起動時刻境界と経路単位の重複排除で Discord には送られない。
    const recentSightings = this.db.query(RECENT_SIGHTINGS_SQL);
    const hasSeenByPair = this.db.query(HAS_SEEN_BY_PAIR_SQL);
    const hasSeenPost = (postId: string): boolean => {
      const key = { receiverId: observation.receiverId, targetId: observation.targetId, postId };
      const recent = recentSightings.get({ ...key, limit: RECENT_SIGHTING_LIMIT }) as {
        sightings: number;
        seen: number;
      };
      if (recent.seen === 1) return true;
      if (recent.sightings < RECENT_SIGHTING_LIMIT) return false;
      return hasSeenByPair.get(key) !== null;
    };
    const insertPost = this.db.query(
      `INSERT INTO internal_graphql_observation_posts (
         observation_id, post_id, created_at, author_user_id, author_handle,
         types_json, referenced_post_ids_json, referenced_author_handle, media_types_json,
         raw_result_json, is_new, is_target_author
       ) VALUES (
         $observationId, $postId, $createdAt, $authorUserId, $authorHandle,
         $typesJson, $referencedPostIdsJson, $referencedAuthorHandle, $mediaTypesJson,
         $rawResultJson, $isNew, $isTargetAuthor
       )
       RETURNING id`,
    );
    return this.db.transaction(() => {
      const inserted = insertObservation.get({ ...observation }) as { id: number };
      let newPostCount = 0;
      let targetPostCount = 0;
      const newTargetPosts: NewTargetPost[] = [];
      const targetPosts: NewTargetPost[] = [];
      for (const post of posts) {
        const isNew = hasSeenPost(post.postId) ? 0 : 1;
        targetPostCount += post.isTargetAuthor;
        newPostCount += isNew * post.isTargetAuthor;
        // 初出でない投稿の生 JSON は保存しない。同じ投稿を毎周回入れ直すことになり、
        // しかも同じ内容は観測の response_text にも初出時の行にも既にある。
        // 保持期間切れで raw_result_json が NULL になった行と同じ形なので、読み手はそのまま扱える。
        const storedPost = insertPost.get({
          observationId: inserted.id,
          ...post,
          rawResultJson: isNew === 1 ? post.rawResultJson : null,
          isNew,
        }) as { id: number };
        if (post.isTargetAuthor === 1) {
          const targetPost = {
            id: storedPost.id,
            postId: post.postId,
            createdAt: post.createdAt,
            authorHandle: post.authorHandle,
            typesJson: post.typesJson,
            referencedPostIdsJson: post.referencedPostIdsJson,
            referencedAuthorHandle: post.referencedAuthorHandle,
            mediaTypesJson: post.mediaTypesJson,
            isNew: isNew === 1,
          };
          targetPosts.push(targetPost);
          if (isNew === 1) newTargetPosts.push(targetPost);
        }
      }
      this.db
        .query(
          `UPDATE internal_graphql_observations
           SET post_count = $postCount, target_post_count = $targetPostCount, new_post_count = $newPostCount
           WHERE id = $observationId`,
        )
        .run({
          observationId: inserted.id,
          postCount: posts.length,
          targetPostCount,
          newPostCount,
        });
      return {
        observationId: inserted.id,
        newPostCount,
        postCount: posts.length,
        targetPostCount,
        newTargetPosts,
        targetPosts,
      };
    })();
  }

  listRecent(
    limit: number,
    filter: { targetHandle?: string; errorsOnly?: boolean } = {},
    page?: TimePage,
  ): ObservationView[] {
    // 条件をパラメータで切り替える形 ($errorsOnly = 0 OR ...) にしないのは、SQLite が部分索引
    // を使えず、失敗の少ない表を全行読むため。
    const errorsCondition = filter.errorsOnly ? `AND (${OBSERVATION_ERROR_PREDICATE})` : "";
    const rows = this.db
      .query(
        recentPageSql(
          `SELECT observations.id AS id, observations.receiver_id AS receiverId, receivers.label AS receiverLabel,
                observations.target_id AS targetId, targets.handle AS targetHandle,
                observations.fetched_at AS fetchedAt, observations.completed_at AS completedAt,
                observations.query_id AS queryId, observations.response_status AS responseStatus,
                observations.transaction_id AS transactionId,
                (observations.response_text IS NOT NULL) AS hasResponseText,
                observations.rate_limit_limit AS rateLimitLimit,
                observations.rate_limit_remaining AS rateLimitRemaining,
                observations.rate_limit_reset_at AS rateLimitResetAt,
                observations.error, observations.parse_error AS parseError,
                observations.post_count AS postCount, observations.target_post_count AS targetPostCount,
                observations.new_post_count AS newPostCount
         FROM internal_graphql_observations AS observations
         JOIN receivers ON receivers.id = observations.receiver_id
         JOIN watch_targets AS targets ON targets.id = observations.target_id
         WHERE ($targetHandle IS NULL OR targets.handle = $targetHandle)
           ${errorsCondition}`,
          "observations.fetched_at",
          "observations.id",
          "fetchedAt",
          page,
        ),
      )
      .all({
        limit,
        targetHandle: filter.targetHandle ?? null,
        ...page,
      }) as Array<
      Omit<ObservationView, "transactionVerification"> & { transactionId: string | null }
    >;
    return rows.map(({ transactionId, ...row }) => ({
      ...row,
      transactionVerification:
        transactionId === null
          ? null
          : (recoverTransactionVerification(transactionId)?.slice(0, 16) ?? null),
    }));
  }

  getResponseText(id: number): { id: number; responseText: string | null } | null {
    return this.db
      .query(
        "SELECT id, response_text AS responseText FROM internal_graphql_observations WHERE id = $id",
      )
      .get({ id }) as { id: number; responseText: string | null } | null;
  }

  listPostsForObservation(observationId: number): Array<Record<string, unknown>> {
    return this.db
      .query(
        `SELECT id, post_id AS postId, created_at AS createdAt, author_user_id AS authorUserId,
                author_handle AS authorHandle, types_json AS typesJson,
                referenced_post_ids_json AS referencedPostIdsJson,
                referenced_author_handle AS referencedAuthorHandle,
                media_types_json AS mediaTypesJson, raw_result_json AS rawResultJson,
                is_new AS isNew, is_target_author AS isTargetAuthor
         FROM internal_graphql_observation_posts
         WHERE observation_id = $observationId
         ORDER BY id`,
      )
      .all({ observationId }) as Array<Record<string, unknown>>;
  }

  /**
   * 投稿は周回ごとに取り直されて観測の数だけ行があるので、件数と最終時刻は全体から、行は古い順に limit 件だけ返す。
   * リポストの元投稿 ID からは引かない。referenced_post_ids_json には索引が無く、全行を走査することになるため。
   */
  listPostSightings(
    postIds: readonly string[],
    limit: number,
  ): { count: number; lastFetchedAt: string | null; sightings: PostSightingView[] } {
    const params = { postIds: JSON.stringify(postIds) };
    const summary = this.db
      .query(
        `SELECT count(*) AS count, max(observations.fetched_at) AS lastFetchedAt
         FROM internal_graphql_observation_posts AS posts
         JOIN internal_graphql_observations AS observations ON observations.id = posts.observation_id
         WHERE posts.post_id IN (SELECT value FROM json_each($postIds))`,
      )
      .get(params) as { count: number; lastFetchedAt: string | null };
    const sightings = this.db
      .query(
        `SELECT posts.id, posts.observation_id AS observationId, posts.post_id AS postId,
                receivers.label AS receiverLabel, targets.handle AS targetHandle,
                observations.fetched_at AS fetchedAt, posts.created_at AS createdAt,
                posts.author_handle AS authorHandle, posts.types_json AS typesJson,
                posts.referenced_post_ids_json AS referencedPostIdsJson,
                posts.media_types_json AS mediaTypesJson, posts.is_new AS isNew,
                posts.is_target_author AS isTargetAuthor
         FROM internal_graphql_observation_posts AS posts
         JOIN internal_graphql_observations AS observations ON observations.id = posts.observation_id
         JOIN receivers ON receivers.id = observations.receiver_id
         JOIN watch_targets AS targets ON targets.id = observations.target_id
         WHERE posts.post_id IN (SELECT value FROM json_each($postIds))
         ORDER BY posts.id
         LIMIT $limit`,
      )
      .all({ ...params, limit }) as PostSightingView[];
    return { ...summary, sightings };
  }

  latestFetchedAt(receiverId: number): string | null {
    const row = this.db
      .query(
        "SELECT max(fetched_at) AS fetchedAt FROM internal_graphql_observations WHERE receiver_id = $receiverId",
      )
      .get({ receiverId }) as { fetchedAt: string | null };
    return row.fetchedAt;
  }
}
