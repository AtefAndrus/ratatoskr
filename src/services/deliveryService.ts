import { setTimeout as delay } from "node:timers/promises";

import type {
  DeliveryOutcome,
  DeliveryRepository,
  DeliverySource,
  NewQueuedDelivery,
  QueueKey,
  QueuedDelivery,
} from "../db/repositories/deliveries";
import type { GuildSettingsRepository } from "../db/repositories/guildSettings";
import type { RouteRepository } from "../db/repositories/routes";
import { isFxEmbedDomain, rewritePostUrl } from "../linkDomain";
import { isMediaAllowed, type MediaFilter, type MediaTypes } from "../mediaFilter";
import { isKindAllowed, type PostKind, type RouteKinds } from "../postKinds";
import { errorText } from "../utils/errorText";
import { logger } from "../utils/logger";
import { metrics } from "../utils/metrics";
import { noteActivity } from "../utils/stallWatch";
import { createdAtFromPostId, xSnowflakeTimestampMs } from "../x/snowflake";

const DELIVERY_RETRY_INTERVAL_MS = 30_000;
const SENDING_HEARTBEAT_MS = 30_000;
/** 送信中の行の更新が途絶えてから、送信していたプロセスが止まったとみなすまでの時間。更新の 3 回の失敗まで待つ。 */
const SENDING_STALE_MS = 2 * 60_000;

// SQLite は投稿先の削除後にキュー行の番号を再利用するので、送信結果を保存するときと同じ項目で区別する。
function queueIdentity({ id, routeId, postId, queuedAt }: QueueKey): string {
  return JSON.stringify([id, routeId, postId, queuedAt]);
}

export interface DiscordPostSender {
  /** `sendKey` が同じ送信は、送り直しとみなして、二重に届かないようにする。 */
  sendPostUrl(channelId: string, postUrl: string, sendKey: string): Promise<SentPost>;
}

export interface SentPost {
  messageId: string;
  embedLinks: boolean | null;
}

export interface EmbedRepairScheduler {
  schedule(target: { channelId: string; messageId: string; sentAtMs: number }): void;
}

export interface DeliveryResult {
  queued: number;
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

/**
 * 送信の結果を DB に保存できなければ、プロセスの中に持ったまま保存し直す。
 * 保存する前にプロセスが止まると、Discord が受理したか分からないので、欠落を避けるため再送する。
 */
export class DeliveryService {
  private draining: Promise<void> | null = null;
  private retrying: Promise<void> | null = null;
  private failedWhileWaiting: Set<string> | null = null;
  private readonly scheduled = new Set<string>();
  private stopping = false;
  /** 送信中か、送り終えたのに結果を保存できていない行。DB ではどちらも送信中なので、回収の対象から外す。 */
  private readonly unsettled = new Map<QueuedDelivery, DeliveryOutcome | null>();
  private heartbeat: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly routes: RouteRepository,
    private readonly deliveries: DeliveryRepository,
    private readonly sender: DiscordPostSender,
    private readonly guildSettings: GuildSettingsRepository | null = null,
    private readonly embedRepair: EmbedRepairScheduler | null = null,
  ) {}

  async run(signal: AbortSignal, intervalMs = DELIVERY_RETRY_INTERVAL_MS): Promise<void> {
    signal.addEventListener(
      "abort",
      () => {
        this.stopping = true;
      },
      { once: true },
    );
    while (!signal.aborted) {
      await this.drain();
      await delay(intervalMs, undefined, { signal }).catch(() => undefined);
    }
    this.stopping = true;
    await this.waitForIdle();
  }

  async waitForIdle(): Promise<void> {
    await this.draining;
  }

  async deliver(
    post: DeliverablePost,
    attemptedAt = new Date().toISOString(),
  ): Promise<DeliveryResult> {
    return await this.deliverBatch([post], attemptedAt);
  }

  /** `afterEnqueue` はキューへの投入と同じトランザクションで呼び、それが返した関数は、確定した直後に呼ぶ。 */
  async deliverBatch(
    posts: readonly DeliverablePost[],
    attemptedAt: string,
    afterEnqueue: () => (() => void) | null = () => null,
  ): Promise<DeliveryResult> {
    const result: DeliveryResult = { queued: 0, skipped: 0, filtered: 0 };
    const candidates: Array<{ input: NewQueuedDelivery; reobserved: boolean }> = [];
    for (const post of posts) {
      const { reobserved, queueInputs, filtered } = await this.prepare(post, attemptedAt);
      result.filtered += filtered;
      for (const input of queueInputs) candidates.push({ input, reobserved });
    }
    const enqueued: QueueKey[] = [];
    let recordedDuplicates = 0;
    const afterCommit: Array<(() => void) | null> = [];
    this.deliveries.enqueueBatch(
      candidates.map(({ input }) => input),
      (keys) => {
        for (const [index, { input, reobserved }] of candidates.entries()) {
          const key = keys[index];
          if (key !== null && key !== undefined) {
            enqueued.push(key);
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
        afterCommit.push(afterEnqueue());
      },
    );
    for (const run of afterCommit) run?.();
    metrics.increment("delivery.skipped_duplicate", recordedDuplicates);
    result.queued = enqueued.length;
    if (enqueued.length > 0) void this.schedule(enqueued);
    return result;
  }

  private async prepare(post: DeliverablePost, attemptedAt: string): Promise<PreparedPost> {
    const routes = this.routes.listEnabledByTarget(post.targetId);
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
      if (createdAt === null) {
        filtered += 1;
        continue;
      }
      const postMs = Date.parse(createdAt);
      const snowflakeMs = xSnowflakeTimestampMs(post.postId);
      // 投稿先の作成時刻を秒に切り捨てて比べると、同じ秒の作成より前の投稿まで送る。
      const comparisonMs =
        snowflakeMs !== null && Math.floor(postMs / 1000) === Math.floor(snowflakeMs / 1000)
          ? snowflakeMs
          : postMs;
      if (comparisonMs < Date.parse(route.createdAt)) {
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
    this.retrying ??= this.schedule(null).finally(() => {
      this.retrying = null;
    });
    await this.retrying;
  }

  private schedule(keys: readonly QueueKey[] | null): Promise<void> {
    if (this.stopping) return Promise.resolve();
    const previous = this.draining;
    if (keys !== null) {
      for (const key of keys) this.scheduled.add(queueIdentity(key));
    } else if (previous !== null) {
      this.failedWhileWaiting = new Set();
    }
    const pass = this.sendAfter(previous, keys).finally(() => {
      if (this.draining === pass) this.draining = null;
    });
    this.draining = pass;
    return pass;
  }

  private async sendAfter(
    previous: Promise<void> | null,
    keys: readonly QueueKey[] | null,
  ): Promise<void> {
    if (previous !== null) await previous;
    if (keys !== null) {
      for (const key of keys) this.scheduled.delete(queueIdentity(key));
    }
    if (this.stopping) return;
    try {
      if (keys === null) await this.drainReady();
      else await this.sendReady(keys);
    } catch (error) {
      // DB が一時的にロックされても、後続の投入と定期再送を続ける。
      logger.error("Delivery pass failed", { error });
    }
  }

  private async drainReady(): Promise<void> {
    const excluded = this.failedWhileWaiting;
    this.failedWhileWaiting = null;
    this.saveUnsavedOutcomes();
    noteActivity("delivery.recoverAbandoned");
    const nowMs = Date.now();
    this.deliveries.recoverAbandoned(
      new Date(nowMs - SENDING_STALE_MS).toISOString(),
      new Date(nowMs).toISOString(),
      [...this.unsettled.keys()].map(({ id }) => id),
    );
    noteActivity("delivery.listReadyKeys");
    const ready = this.deliveries.listReadyKeys();
    await this.sendReady(
      excluded === null ? ready : ready.filter((key) => !excluded.has(queueIdentity(key))),
    );
  }

  private async sendReady(readyKeys: readonly QueueKey[]): Promise<void> {
    for (const key of readyKeys) {
      if (this.stopping) break;
      // 一覧を読んだ後にも失敗分が再投入される。定期再送で先に試すと、失敗直後に投入分でまた送ってしまう。
      if (this.scheduled.has(queueIdentity(key))) continue;
      noteActivity(`delivery.claimQueued ${key.id}`);
      const queued = this.deliveries.claimQueued(key, new Date().toISOString());
      if (queued === null) continue;
      this.unsettled.set(queued, null);
      this.heartbeat ??= setInterval(() => this.keepUnsettled(), SENDING_HEARTBEAT_MS);
      const outcome = await this.send(queued);
      // 定期再送が順番を待つ間に失敗した分まで同じ周回で拾うと、失敗直後にまた送ってしまう。
      if (outcome.status === "failed") this.failedWhileWaiting?.add(queueIdentity(queued));
      this.unsettled.set(queued, outcome);
      // 保存に失敗しても抜けない。残りの行を送り、この結果は後で保存し直す。
      this.saveOutcome(queued, outcome);
    }
  }

  private async send(queued: QueuedDelivery): Promise<DeliveryOutcome> {
    try {
      const linkDomain = this.guildSettings?.get(queued.guildId).linkDomain ?? "x.com";
      const sent = await this.sender.sendPostUrl(
        queued.channelId,
        rewritePostUrl(queued.postUrl, linkDomain),
        // URL で区別しないのは、自分の投稿のリポストが元の投稿と同じ URL になるためである。
        // キューの行の番号を使わないのは、投稿先を消した後に番号が使い回されうるためである。
        `${queued.routeId}:${queued.postId}`,
      );
      const sentAtMs = Date.now();
      if (isFxEmbedDomain(linkDomain)) this.scheduleEmbedRepair(queued.channelId, sent, sentAtMs);
      metrics.increment("delivery.sent");
      logger.info("Delivered post", {
        source: queued.source,
        channelId: queued.channelId,
        postUrl: queued.postUrl,
      });
      const finishedAt = new Date(sentAtMs).toISOString();
      return { status: "sent", messageId: sent.messageId, finishedAt };
    } catch (error) {
      metrics.increment("delivery.failed");
      logger.warn("Delivery failed", {
        channelId: queued.channelId,
        postUrl: queued.postUrl,
        error,
      });
      return { status: "failed", error: errorText(error), finishedAt: new Date().toISOString() };
    }
  }

  private scheduleEmbedRepair(channelId: string, sent: SentPost, sentAtMs: number): void {
    if (sent.embedLinks !== true) {
      metrics.increment("embed_repair.ineligible");
      return;
    }
    try {
      this.embedRepair?.schedule({ channelId, messageId: sent.messageId, sentAtMs });
    } catch (error) {
      logger.warn("Embed repair scheduling failed", { channelId, error });
    }
  }

  /** 保存できていない結果を保存し直す。停止のときは、すべての送信が終わってから DB を閉じる前に呼ぶ。 */
  saveUnsavedOutcomes(): void {
    for (const [queued, outcome] of this.unsettled) {
      if (outcome !== null) this.saveOutcome(queued, outcome);
    }
  }

  private saveOutcome(queued: QueuedDelivery, outcome: DeliveryOutcome): void {
    try {
      this.deliveries.recordAttempt(queued, outcome);
    } catch (error) {
      logger.error("Delivery result could not be saved; will retry", {
        channelId: queued.channelId,
        postUrl: queued.postUrl,
        status: outcome.status,
        error,
      });
      return;
    }
    this.unsettled.delete(queued);
    if (this.unsettled.size > 0 || this.heartbeat === null) return;
    clearInterval(this.heartbeat);
    this.heartbeat = null;
  }

  private keepUnsettled(): void {
    this.saveUnsavedOutcomes();
    for (const queued of this.unsettled.keys()) {
      try {
        this.deliveries.touchSending(queued, new Date().toISOString());
      } catch (error) {
        logger.warn("Delivery heartbeat failed", { channelId: queued.channelId, error });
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
    if (typeof this.source !== "function") return isKindAllowed(routeKinds, this.source);
    if (routeKinds.posts === routeKinds.quotes) return routeKinds.posts;
    return isKindAllowed(routeKinds, await this.resolve(this.source));
  }

  async forQueue(routeKinds: RouteKinds): Promise<readonly PostKind[]> {
    if (typeof this.source !== "function") return this.source;
    if (routeKinds.posts === routeKinds.quotes) return ["posts", "quotes"];
    return await this.resolve(this.source);
  }

  private resolve(source: () => Promise<readonly PostKind[]>): Promise<readonly PostKind[]> {
    this.resolved ??= source().catch((error: unknown) => {
      logger.warn("Post kind resolution failed; treating as post or quote", { error });
      return ["posts", "quotes"] as const;
    });
    return this.resolved;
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
