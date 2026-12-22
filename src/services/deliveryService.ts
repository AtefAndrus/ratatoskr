import { setTimeout as delay } from "node:timers/promises";

import type {
  DeliveryRepository,
  DeliverySource,
  NewQueuedDelivery,
} from "../db/repositories/deliveries";
import type { GuildSettingsRepository, LinkDomain } from "../db/repositories/guildSettings";
import type { RouteRecord, RouteRepository } from "../db/repositories/routes";
import { isMediaAllowed, type MediaFilter, type MediaTypes } from "../mediaFilter";
import { isKindAllowed, type PostKind, type RouteKinds } from "../postKinds";
import { errorText } from "../utils/errorText";
import { logger } from "../utils/logger";
import { metrics } from "../utils/metrics";
import { noteActivity } from "../utils/stallWatch";
import { createdAtFromPostId } from "../x/snowflake";

const DELIVERY_RETRY_INTERVAL_MS = 30_000;

export interface DiscordPostSender {
  sendPostUrl(channelId: string, postUrl: string): Promise<SentPost>;
}

export interface SentPost {
  messageId: string;
  embedLinks: boolean | null;
}

export interface EmbedRepairScheduler {
  schedule(target: { channelId: string; messageId: string; sentAtMs: number }): void;
}

export interface DeliveryResult {
  sent: number;
  failed: number;
  skipped: number;
  /** 経路の種別設定で送らなかった件数。 */
  filtered: number;
}

/**
 * 投稿の種別。確定していれば配列、Web Push のように通常投稿と引用を区別できない場合は
 * 必要になったときだけ呼ばれる解決関数を渡す。
 */
export type PostKindsSource = readonly PostKind[] | (() => Promise<readonly PostKind[]>);

/**
 * 投稿の添付メディア。種別とは別の軸で、どちらか一方だけが未確定になることがある。
 * Web Push のリポストは種別が確定していてメディアだけ引く必要がある。
 */
export type MediaTypesSource = MediaTypes | (() => Promise<MediaTypes>);

export interface DeliverablePost {
  source: DeliverySource;
  sourceRecordId: number;
  targetId: number;
  /** 通知主体側の投稿 ID。リポストでは元投稿ではなくリポスト自体の ID で、重複排除キーに使う。 */
  postId: string;
  postUrl: string;
  createdAt?: string | null;
  kinds: PostKindsSource;
  mediaTypes: MediaTypesSource;
  /**
   * 同じ取得経路で既に見た投稿。観測の保存後かつキュー投入前の停止で落とさないよう投入は毎回試すが、
   * 重複と除外の記録は初出時だけに絞る。毎周回記録すると配信履歴が取得回数に比例して膨らむため。
   */
  reobserved?: boolean;
}

interface PreparedPost {
  reobserved: boolean;
  queueInputs: NewQueuedDelivery[];
  filtered: number;
}

/** x.com の投稿 URL をサーバー設定のドメインに差し替える。x.com 以外のホストはそのまま返す。 */
export function rewritePostUrl(postUrl: string, linkDomain: LinkDomain): string {
  if (linkDomain === "x.com") return postUrl;
  let parsed: URL;
  try {
    parsed = new URL(postUrl);
  } catch {
    return postUrl;
  }
  if (parsed.hostname !== "x.com" && parsed.hostname !== "www.x.com") return postUrl;
  parsed.hostname = linkDomain;
  return parsed.toString();
}

/** Discord 受理後から送信済み状態の保存までに停止した場合は、欠落を避けるため再送する。 */
export class DeliveryService {
  private draining: Promise<void> | null = null;

  constructor(
    private readonly routes: RouteRepository,
    private readonly deliveries: DeliveryRepository,
    private readonly sender: DiscordPostSender,
    private readonly guildSettings: GuildSettingsRepository | null = null,
    private readonly embedRepair: EmbedRepairScheduler | null = null,
  ) {
    this.deliveries.recoverSending(new Date().toISOString());
  }

  async run(signal: AbortSignal, intervalMs = DELIVERY_RETRY_INTERVAL_MS): Promise<void> {
    while (!signal.aborted) {
      try {
        await this.drain();
      } catch (error) {
        // 例外でループを抜けると、プロセスが動いている間は再試行が再開せず、/health にも表れない。
        // デプロイ中に新旧のコンテナが同じ DB へ書くと、キュー行の取得が SQLITE_BUSY で失敗しうる。
        logger.error("Delivery retry pass failed", { error });
      }
      await delay(intervalMs, undefined, { signal }).catch(() => undefined);
    }
  }

  async deliver(
    post: DeliverablePost,
    attemptedAt = new Date().toISOString(),
  ): Promise<DeliveryResult> {
    return await this.deliverBatch([post], attemptedAt);
  }

  async deliverBatch(
    posts: readonly DeliverablePost[],
    attemptedAt: string,
    afterEnqueue: () => void = () => undefined,
  ): Promise<DeliveryResult> {
    const result: DeliveryResult = { sent: 0, failed: 0, skipped: 0, filtered: 0 };
    const candidates: Array<{ input: NewQueuedDelivery; reobserved: boolean }> = [];
    for (const post of posts) {
      const { reobserved, queueInputs, filtered } = await this.prepare(post, attemptedAt);
      result.filtered += filtered;
      candidates.push(...queueInputs.map((input) => ({ input, reobserved })));
    }
    const enqueued: Array<{ id: number; routeId: number; postId: string }> = [];
    let recordedDuplicates = 0;
    this.deliveries.enqueueBatch(
      candidates.map(({ input }) => input),
      (queueIds) => {
        for (const [index, { input, reobserved }] of candidates.entries()) {
          const id = queueIds[index];
          if (id !== null && id !== undefined) {
            enqueued.push({ id, routeId: input.routeId, postId: input.postId });
            continue;
          }
          result.skipped += 1;
          if (reobserved) continue;
          this.deliveries.record({
            source: input.source,
            sourceRecordId: input.sourceRecordId,
            routeId: input.routeId,
            attemptedAt,
            status: "skipped_duplicate",
          });
          recordedDuplicates += 1;
        }
        afterEnqueue();
      },
    );
    metrics.increment("delivery.skipped_duplicate", recordedDuplicates);
    await this.drainEnqueued(enqueued.map(({ id }) => id));
    for (const { routeId, postId } of enqueued) {
      const state = this.deliveries.queueState(routeId, postId);
      if (state === "sent") result.sent += 1;
      else if (state === "failed") result.failed += 1;
    }
    return result;
  }

  private async prepare(post: DeliverablePost, attemptedAt: string): Promise<PreparedPost> {
    const routes = dedupeByChannel(this.routes.listEnabledByTarget(post.targetId));
    let filtered = 0;
    const kinds = new KindsResolver(post.kinds);
    const media = new MediaResolver(post.mediaTypes);
    const reobserved = post.reobserved === true;
    const increment = (name: string): void => {
      if (!reobserved) metrics.increment(name);
    };
    const queueInputs: NewQueuedDelivery[] = [];
    for (const route of routes) {
      // 種別で落ちる経路のためにメディアを引かない。取得は種別の判定より後に置く。
      if (!(await kinds.isAllowed(route.kinds))) {
        increment("delivery.filtered");
        filtered += 1;
        continue;
      }
      if (!(await media.isAllowed(route.mediaFilter))) {
        increment("delivery.filtered");
        increment("delivery.filtered_media");
        if ((await media.resolve()) === null) increment("delivery.media_unknown");
        filtered += 1;
        continue;
      }
      const createdAt =
        post.createdAt === undefined
          ? attemptedAt
          : (post.createdAt ?? createdAtFromPostId(post.postId));
      if (
        createdAt === null ||
        new Date(createdAt).getTime() < new Date(route.createdAt).getTime()
      ) {
        filtered += 1;
        continue;
      }
      const resolvedKinds = await kinds.forQueue(route.kinds);
      queueInputs.push({
        targetId: post.targetId,
        routeId: route.id,
        postId: post.postId,
        postUrl: post.postUrl,
        kindsJson: JSON.stringify(resolvedKinds),
        postCreatedAt: createdAt,
        source: post.source,
        sourceRecordId: post.sourceRecordId,
        queuedAt: attemptedAt,
      });
    }
    return { reobserved, queueInputs, filtered };
  }

  async drain(): Promise<void> {
    if (this.draining !== null) return await this.draining;
    this.draining = this.drainReady().finally(() => {
      this.draining = null;
    });
    return await this.draining;
  }

  private async drainReady(): Promise<void> {
    noteActivity("delivery.listReadyIds");
    const readyIds = this.deliveries.listReadyIds();
    await this.sendReadyIds(readyIds);
  }

  private async drainEnqueued(ids: readonly number[]): Promise<void> {
    while (this.draining !== null) await this.draining;
    this.draining = this.sendReadyIds(ids).finally(() => {
      this.draining = null;
    });
    await this.draining;
  }

  private async sendReadyIds(readyIds: readonly number[]): Promise<void> {
    for (const id of readyIds) {
      const attemptedAt = new Date().toISOString();
      noteActivity(`delivery.claimQueued ${id}`);
      const queued = this.deliveries.claimQueued(id, attemptedAt);
      if (queued === null) continue;
      try {
        const linkDomain = this.guildSettings?.get(queued.guildId).linkDomain ?? "x.com";
        const sent = await this.sender.sendPostUrl(
          queued.channelId,
          rewritePostUrl(queued.postUrl, linkDomain),
        );
        const sentAtMs = Date.now();
        this.deliveries.record({
          source: queued.source,
          sourceRecordId: queued.sourceRecordId,
          routeId: queued.routeId,
          attemptedAt,
          status: "sent",
          discordMessageId: sent.messageId,
        });
        this.deliveries.markQueueSent(
          queued.id,
          queued.routeId,
          queued.postId,
          sent.messageId,
          new Date(sentAtMs).toISOString(),
        );
        if (linkDomain === "fixupx.com" || linkDomain === "fixvx.com") {
          if (sent.embedLinks === true) {
            try {
              this.embedRepair?.schedule({
                channelId: queued.channelId,
                messageId: sent.messageId,
                sentAtMs,
              });
            } catch (error) {
              logger.warn("Embed repair scheduling failed", { channelId: queued.channelId, error });
            }
          } else {
            metrics.increment("embed_repair.ineligible");
          }
        }
        metrics.increment("delivery.sent");
        logger.info("Delivered post", {
          source: queued.source,
          channelId: queued.channelId,
          postUrl: queued.postUrl,
        });
      } catch (error) {
        const message = errorText(error);
        this.deliveries.record({
          source: queued.source,
          sourceRecordId: queued.sourceRecordId,
          routeId: queued.routeId,
          attemptedAt,
          status: "failed",
          error: message,
        });
        this.deliveries.markQueueFailed(queued.id, message, new Date().toISOString());
        metrics.increment("delivery.failed");
        logger.warn("Delivery failed", {
          channelId: queued.channelId,
          postUrl: queued.postUrl,
          error,
        });
      }
    }
  }
}

/**
 * 種別の解決を経路の設定が本当に必要とするときまで遅らせる。
 * 通常投稿と引用の扱いが同じ経路なら、どちらであっても結果は変わらないので解決関数を呼ばない。
 * 解決に失敗したときは通常投稿と引用の両方の可能性を残し、どちらかを許可していれば送る (取りこぼしより重複の方が軽いため)。
 */
class KindsResolver {
  private resolved: Promise<readonly PostKind[]> | null = null;

  constructor(private readonly source: PostKindsSource) {}

  async isAllowed(routeKinds: RouteKinds): Promise<boolean> {
    if (this.treatsPostAndQuoteAlike(routeKinds)) return routeKinds.posts;
    return isKindAllowed(routeKinds, await this.resolve());
  }

  async forQueue(routeKinds: RouteKinds): Promise<readonly PostKind[]> {
    if (this.treatsPostAndQuoteAlike(routeKinds)) return ["posts", "quotes"];
    return await this.resolve();
  }

  private treatsPostAndQuoteAlike(routeKinds: RouteKinds): boolean {
    return typeof this.source === "function" && routeKinds.posts === routeKinds.quotes;
  }

  private async resolve(): Promise<readonly PostKind[]> {
    if (typeof this.source !== "function") return this.source;
    this.resolved ??= this.source().catch((error: unknown) => {
      logger.warn("Post kind resolution failed; treating as post or quote", { error });
      return ["posts", "quotes"] as const;
    });
    return await this.resolved;
  }
}

/**
 * メディアの解決を、経路の設定が本当に必要とするまで遅らせる。
 * 種別と違い、解決できなかったときは送らない側へ倒す。
 * 「画像付きのみ」を選んだ経路にテキストだけの投稿が混じる方が、取りこぼしより重いため。
 * 解決結果は投稿 1 件のあいだ保持する。失敗も保持するので、同じ投稿で二度引くことはない。
 */
class MediaResolver {
  private resolved: Promise<MediaTypes> | null = null;

  constructor(private readonly source: MediaTypesSource) {}

  async isAllowed(filter: MediaFilter): Promise<boolean> {
    if (filter === "all") return true;
    return isMediaAllowed(filter, await this.resolve());
  }

  async resolve(): Promise<MediaTypes> {
    if (typeof this.source !== "function") return this.source;
    this.resolved ??= this.source().catch((error: unknown) => {
      logger.warn("Media resolution failed; treating as undetermined", { error });
      return null;
    });
    return await this.resolved;
  }
}

function dedupeByChannel(routes: RouteRecord[]): RouteRecord[] {
  const byChannel = new Map<string, RouteRecord>();
  for (const route of routes) {
    if (!byChannel.has(route.channelId)) byChannel.set(route.channelId, route);
  }
  return [...byChannel.values()];
}
