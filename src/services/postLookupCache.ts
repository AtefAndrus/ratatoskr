import type { ExchangeRepository } from "../db/repositories/exchanges";
import { type PostLookup, postLookupFromPost } from "../pipeline/webpushPipeline";
import { metrics } from "../utils/metrics";
import { SharedPromiseCache } from "../utils/sharedPromiseCache";
import type { XInternalGraphqlClient } from "../x/internalGraphql";

/** 投稿を引いた結果を覚えておく投稿の件数。通知が届いてから配信するまでの間だけ効けばよいので小さくてよい。 */
const DEFAULT_LIMIT = 500;

type TweetLookupClient = Pick<XInternalGraphqlClient, "fetchTweetResult">;

/**
 * 投稿 1 件の種別、メディア、投稿者を、受信アカウントをまたいで一度だけ解決する。
 * 受信アカウントは全員が同じ投稿の通知を受け取るため、経路単位の重複排除より前に走るこの取得だけが
 * 受信台数分だけ重複する。解決中の Promise ごと共有して 1 回に畳む。
 * 投稿の種別は後から変わらないので、期限切れは設けず件数だけで打ち切る。
 */
export class PostLookupCache {
  private readonly cache: SharedPromiseCache<PostLookup>;

  constructor(
    private readonly exchanges: Pick<ExchangeRepository, "record">,
    limit = DEFAULT_LIMIT,
  ) {
    this.cache = new SharedPromiseCache<PostLookup>(limit);
  }

  /**
   * ほかの受信アカウントの取得を待って失敗したら、自分で引き直す。
   * 認証切れのようにアカウントごとの失敗で、正常な受信アカウントの通知まで落とさないため。
   */
  async get(receiverId: number, client: TweetLookupClient, postId: string): Promise<PostLookup> {
    for (;;) {
      let fetched = false;
      try {
        return await this.cache.get(postId, () => {
          fetched = true;
          return this.fetch(receiverId, client, postId);
        });
      } catch (error) {
        if (fetched) throw error;
      }
    }
  }

  /**
   * 投稿 1 件を内部 GraphQL で引く。応答は調査用に外部交換記録へ残す。
   * 投稿そのものを取得できないか、別の投稿が返れば例外にする。共有キャッシュは失敗を捨てるので、次の通知で引き直せる。
   * メディアが読めなかっただけなら成功として返す。取得は成立しており、種別は確定しているため。
   */
  private async fetch(
    receiverId: number,
    client: TweetLookupClient,
    postId: string,
  ): Promise<PostLookup> {
    const result = await client.fetchTweetResult(postId);
    const mismatch =
      result.post === null || result.post.postId === postId
        ? null
        : `引いた投稿と違う ID の投稿が返りました: ${result.post.postId}`;
    const error = result.error ?? result.parseError ?? mismatch;
    this.exchanges.record({
      source: "x_tweet_lookup",
      receiverId,
      occurredAt: result.fetchedAt,
      method: "GET",
      url: result.endpoint,
      requestSummaryJson: JSON.stringify({ postId }),
      responseStatus: result.responseStatus,
      responseText: result.responseText,
      error,
    });
    metrics.increment("internal.tweet_lookups");
    if (result.post === null || mismatch !== null) {
      throw new Error(error ?? "投稿を取得できませんでした");
    }
    return postLookupFromPost(result.post);
  }
}
