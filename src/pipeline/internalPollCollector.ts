import { setTimeout as delay } from "node:timers/promises";

import type { BacklogRepository } from "../db/repositories/backlog";
import type {
  InternalGraphqlRepository,
  StoredTargetPost,
} from "../db/repositories/internalGraphql";
import type { TargetRecord, TargetRepository } from "../db/repositories/targets";
import { mediaTypesFromJson } from "../mediaFilter";
import { kindsFromTypesJson } from "../postKinds";
import type { DeliveryResult, DeliveryService } from "../services/deliveryService";
import { errorText } from "../utils/errorText";
import { logger } from "../utils/logger";
import { metrics } from "../utils/metrics";
import { noteActivity } from "../utils/stallWatch";
import {
  AdaptivePollScheduler,
  type PollCompletion,
  type RateLimitSnapshot,
} from "../x/adaptivePollScheduler";
import type { InternalTimelineFetchResult, XInternalGraphqlClient } from "../x/internalGraphql";
import type { InternalTimelinePost } from "../x/internalPosts";
import { xSnowflakeTimestampMs } from "../x/snowflake";

const IDLE_WAIT_MS = 30_000;
/** 待機を刻む上限。担当替えを取り込むまでの最大の遅れになる。 */
const TARGET_REFRESH_INTERVAL_MS = 30_000;
const BACKLOG_LEASE_MS = 60_000;

export interface InternalPollSummary {
  target: string;
  observationId: number;
  responseStatus: number | null;
  postCount: number;
  targetPostCount: number;
  newPostCount: number;
  rateLimitRemaining: number | null;
  rateLimitResetAt: string | null;
  error: string | null;
  parseError: string | null;
  deliveryQueued: number;
  deliverySkipped: number;
  deliverySuppressed: number;
}

export interface InternalPollStatus {
  targets: string[];
  lastPolledAt: string | null;
  lastError: string | null;
  rateLimitRemaining: number | null;
  rateLimitResetAt: string | null;
}

export interface InternalDeliveryResult extends DeliveryResult {
  suppressed: number;
}

export interface InternalPollCollectorDependencies {
  receiverId: number;
  receiverLabel: string;
  client: Pick<XInternalGraphqlClient, "fetchUserTweetsAndReplies">;
  targets: TargetRepository;
  observations: InternalGraphqlRepository;
  backlog: BacklogRepository;
  delivery: DeliveryService | null;
  selectTargets: (targets: readonly TargetRecord[]) => readonly TargetRecord[];
  onPollResponse?: (responseStatus: number | null) => void;
  scheduler?: AdaptivePollScheduler;
}

/** 最新のページの取得か、取得が途切れた間の投稿をさかのぼる補完の取得か。 */
type PollMode = { kind: "latest" } | { kind: "backfill"; cursor: string; notBefore: string };

/**
 * 監視対象本人のタイムラインを適応間隔で取得し、Web Push が拾わない返信などを補完する。
 * 監視対象は毎周回 DB から読み直すため、/watch add で増えた対象は再起動なしで取り込む。
 * 全対象ではなく自分に割り当てられた分だけを追う。受信アカウント全員が全対象を引くと、
 * 配信は claim で 1 回に落ちるのに X への要求だけが台数倍になるため。
 */
export class InternalPollCollector {
  private readonly scheduler: AdaptivePollScheduler;
  private readonly backfillNext = new Set<number>();
  private readonly status: InternalPollStatus = {
    targets: [],
    lastPolledAt: null,
    lastError: null,
    rateLimitRemaining: null,
    rateLimitResetAt: null,
  };

  constructor(private readonly deps: InternalPollCollectorDependencies) {
    this.scheduler = deps.scheduler ?? new AdaptivePollScheduler([]);
  }

  snapshot(): InternalPollStatus {
    return { ...this.status, targets: [...this.status.targets] };
  }

  async run(signal: AbortSignal): Promise<void> {
    logger.info("Internal poll collector started", { receiver: this.deps.receiverLabel });
    try {
      while (!signal.aborted) {
        const byUserId = this.syncTargets();
        const scheduled = this.scheduler.next();
        if (scheduled === null) {
          await delay(IDLE_WAIT_MS, undefined, { signal }).catch(() => undefined);
          continue;
        }
        if (scheduled.waitMs > 0) {
          // 待機は刻み、待ったあとは必ず担当を読み直す。取得に入ってからでは、
          // その 1 回ぶん (最大 20 秒の取得と保存、送信キューへの投入) だけ担当替えの反映が遅れる。
          const sliceMs = Math.min(scheduled.waitMs, TARGET_REFRESH_INTERVAL_MS);
          await delay(sliceMs, undefined, { signal }).catch(() => undefined);
          if (signal.aborted) break;
          continue;
        }
        const target = byUserId.get(scheduled.target);
        if (target === undefined) continue;
        try {
          const summary = await this.pollScheduledTarget(target, signal);
          this.scheduler.complete(target.userId, completionFromSummary(summary));
          this.status.lastPolledAt = new Date().toISOString();
          this.status.lastError = summary.error ?? summary.parseError;
          this.status.rateLimitRemaining = summary.rateLimitRemaining;
          this.status.rateLimitResetAt = summary.rateLimitResetAt;
          metrics.increment("internal.polls");
          if (summary.error !== null || summary.parseError !== null) {
            metrics.increment("internal.poll_errors");
            logger.warn("Internal poll returned an error", {
              receiver: this.deps.receiverLabel,
              ...summary,
            });
          } else if (summary.newPostCount > 0) {
            logger.info("Internal poll found new posts", {
              receiver: this.deps.receiverLabel,
              ...summary,
            });
          }
        } catch (error) {
          if (signal.aborted && error === signal.reason) break;
          // 保存や配信で例外が出ても収集ループは止めない。
          metrics.increment("internal.poll_errors");
          this.status.lastError = errorText(error);
          logger.error("Internal poll failed", {
            receiver: this.deps.receiverLabel,
            target: target.handle,
            error,
          });
          if (this.scheduler.snapshot().some((state) => state.target === target.userId)) {
            this.scheduler.complete(target.userId, { outcome: "error" });
          }
        }
      }
    } finally {
      logger.info("Internal poll collector stopped", { receiver: this.deps.receiverLabel });
    }
  }

  private async pollScheduledTarget(
    target: TargetRecord,
    signal: AbortSignal,
  ): Promise<InternalPollSummary> {
    if (this.backfillNext.delete(target.id)) {
      const nowMs = Date.now();
      const now = new Date(nowMs).toISOString();
      const leaseUntil = new Date(nowMs + BACKLOG_LEASE_MS).toISOString();
      noteActivity(`backlog.acquire ${this.deps.receiverLabel}/${target.handle}`);
      const progress = this.deps.backlog.acquire(target.id, this.deps.receiverId, now, leaseUntil);
      if (progress !== null && progress.nextCursor !== null) {
        return await this.pollTarget(target, signal, {
          kind: "backfill",
          cursor: progress.nextCursor,
          notBefore: progress.notBefore,
        });
      }
    }
    noteActivity(`backlog.prepareForStartup ${this.deps.receiverLabel}/${target.handle}`);
    this.deps.backlog.prepareForStartup(target.id);
    const summary = await this.pollTarget(target, signal, { kind: "latest" });
    const progress = this.deps.backlog.get(target.id);
    if (progress?.state === "pending" && progress.nextCursor !== null) {
      this.backfillNext.add(target.id);
    }
    return summary;
  }

  private syncTargets(): Map<string, TargetRecord> {
    const enabled = this.deps.selectTargets(this.deps.targets.listEnabled());
    const byUserId = new Map(enabled.map((target) => [target.userId, target]));
    const enabledIds = new Set(enabled.map((target) => target.id));
    for (const targetId of this.backfillNext) {
      if (!enabledIds.has(targetId)) this.backfillNext.delete(targetId);
    }
    for (const state of this.scheduler.snapshot()) {
      if (!byUserId.has(state.target)) this.scheduler.removeTarget(state.target);
    }
    for (const userId of byUserId.keys()) this.scheduler.addTarget(userId);
    this.status.targets = enabled.map((target) => target.handle);
    return byUserId;
  }

  private async pollTarget(
    target: TargetRecord,
    signal: AbortSignal,
    mode: PollMode,
  ): Promise<InternalPollSummary> {
    const result = await this.deps.client.fetchUserTweetsAndReplies(
      target,
      mode.kind === "backfill" ? mode.cursor : undefined,
      signal,
    );
    // 保存や配信で落ちても認証の判断材料は失わないよう、応答を得た時点で先に渡す。
    // 停止後に返ってきた応答は使わない。古い認証情報の結果が次のループへ持ち越される。
    if (!signal.aborted) this.deps.onPollResponse?.(result.responseStatus);
    noteActivity(`observations.recordObservation ${this.deps.receiverLabel}/${target.handle}`);
    const stored = this.deps.observations.recordObservation(
      {
        receiverId: this.deps.receiverId,
        targetId: target.id,
        fetchedAt: result.fetchedAt,
        completedAt: result.completedAt,
        queryId: result.queryId,
        endpoint: result.endpoint,
        variablesJson: JSON.stringify(result.variables),
        featuresJson: JSON.stringify(result.features),
        transactionId: result.transactionId,
        responseStatus: result.responseStatus,
        responseText: result.responseText,
        rateLimitLimit: result.rateLimitLimit,
        rateLimitRemaining: result.rateLimitRemaining,
        rateLimitResetAt: result.rateLimitResetAt,
        error: result.error,
        parseError: result.parseError,
      },
      result.posts.map((post) => ({
        postId: post.postId,
        createdAt: post.createdAt,
        authorUserId: post.authorUserId,
        authorHandle: post.authorHandle,
        typesJson: JSON.stringify(post.types),
        referencedPostIdsJson: JSON.stringify(post.referencedPostIds),
        referencedAuthorHandle: post.referencedAuthorHandle,
        mediaTypesJson: post.mediaTypes === null ? null : JSON.stringify(post.mediaTypes),
        rawResultJson: JSON.stringify(post.rawResult),
        isTargetAuthor: post.authorUserId === target.userId ? 1 : 0,
      })),
    );
    // 投入の準備中に /watch add が確認した新しい名前を、取得したときの名前で戻さない。
    this.refreshNames(target, result.posts);
    const saveBacklogProgress = () => this.saveBacklogProgress(target, mode, result);
    let deliveryResult = { queued: 0, skipped: 0, filtered: 0, suppressed: 0 };
    if (this.deps.delivery === null) {
      saveBacklogProgress()?.();
    } else {
      deliveryResult = await deliverNewInternalPosts({
        delivery: this.deps.delivery,
        target,
        posts: stored.targetPosts,
        attemptedAt: result.completedAt,
        afterEnqueue: saveBacklogProgress,
        ...(mode.kind === "backfill" ? { notBefore: mode.notBefore } : {}),
      });
    }
    return {
      target: target.handle,
      observationId: stored.observationId,
      responseStatus: result.responseStatus,
      postCount: stored.postCount,
      targetPostCount: stored.targetPostCount,
      newPostCount: stored.newPostCount,
      rateLimitRemaining: result.rateLimitRemaining,
      rateLimitResetAt: result.rateLimitResetAt,
      error: result.error,
      parseError: result.parseError,
      deliveryQueued: deliveryResult.queued,
      deliverySkipped: deliveryResult.skipped,
      deliverySuppressed: deliveryResult.suppressed,
    };
  }

  /** 返した関数は、保存を確定した後に呼ぶ。確定の後にすることが無ければ null。 */
  private saveBacklogProgress(
    target: TargetRecord,
    mode: PollMode,
    result: InternalTimelineFetchResult,
  ): (() => void) | null {
    const failure = result.error ?? result.parseError;
    if (mode.kind === "latest") {
      if (failure !== null) return null;
      const own = new Set(
        result.posts
          .filter((post) => post.authorUserId === target.userId)
          .map((post) => post.postId),
      );
      return this.deps.backlog.recordLatest(
        target.id,
        {
          fetchedAt: result.fetchedAt,
          bottomCursor: result.bottomCursor,
          reachesBackToMs: reachesBackTo(result, target.userId),
          ownRegularPostIds: result.regularPostIds.filter((postId) => own.has(postId)),
        },
        result.completedAt,
      );
    }
    if (failure !== null) {
      this.deps.backlog.stop(target.id, this.deps.receiverId, failure, result.completedAt);
      return null;
    }
    this.deps.backlog.savePage({
      targetId: target.id,
      receiverId: this.deps.receiverId,
      requestedCursor: mode.cursor,
      bottomCursor: result.bottomCursor,
      regularPostIds: result.regularPostIds,
      unpinnedPostTimesMs: result.unpinnedPostIds.map(xSnowflakeTimestampMs),
      hasUnknownEntries: result.hasUnknownEntries,
      now: result.completedAt,
    });
    return null;
  }

  /**
   * 名前を /watch add のときにしか取らないと、改名後は Web Push のリポスト通知を監視対象に結べなくなり、
   * まだ設定していない受信アカウントが、前のユーザー名で X を引いて設定できなくなる。
   * リポストの通知は URI が元投稿を指し、監視対象を決められるのはタイトルの表示名だけであるため。
   */
  private refreshNames(target: TargetRecord, posts: readonly InternalTimelinePost[]): void {
    const own = posts.find((post) => post.authorUserId === target.userId);
    if (own === undefined) return;
    const names = {
      handle: own.authorHandle?.toLowerCase() ?? target.handle,
      displayName: own.authorDisplayName?.trim() || target.displayName,
    };
    if (hasSameNames(names, target)) return;
    try {
      // 取得の間に /watch add などが名前を更新していれば、応答の方が古いかもしれないので、次の取得に任せる。
      const current = this.deps.targets.getById(target.id);
      if (current === null || !hasSameNames(current, target)) return;
      this.deps.targets.updateNames(target.id, names);
    } catch (error) {
      logger.warn("Target names could not be updated", { targetId: target.id, names, error });
      return;
    }
    logger.info("Target names updated", {
      targetId: target.id,
      from: { handle: target.handle, displayName: target.displayName },
      to: names,
    });
  }
}

/**
 * X は会話のモジュールを、その中の本人の最も新しい投稿の時刻の位置に並べる。モジュールには古い投稿も入るので、
 * エントリごとに最も新しい本人の投稿だけを見る。他人の投稿と固定投稿は、新しい側のページにも古いものが混ざりうるので見ない。
 * 投稿者を読めない投稿 (削除済みなど) は本人のものとみなす。除くと、最も新しい投稿が読めないモジュールを古いとみなし、
 * 途切れを見落とす。
 */
function reachesBackTo(
  page: Pick<InternalTimelineFetchResult, "entryPostIds" | "posts">,
  targetUserId: string,
): number | null {
  const others = new Set(
    page.posts
      .filter((post) => post.authorUserId !== null && post.authorUserId !== targetUserId)
      .map((post) => post.postId),
  );
  const entryTimes = page.entryPostIds.flatMap((postIds) => {
    const times = postIds
      .filter((postId) => !others.has(postId))
      .flatMap((postId) => xSnowflakeTimestampMs(postId) ?? []);
    return times.length === 0 ? [] : [Math.max(...times)];
  });
  return entryTimes.length === 0 ? null : Math.min(...entryTimes);
}

type TargetNames = Pick<TargetRecord, "handle" | "displayName">;

function hasSameNames(left: TargetNames, right: TargetNames): boolean {
  return left.handle === right.handle && left.displayName === right.displayName;
}

export async function deliverNewInternalPosts(input: {
  delivery: DeliveryService;
  target: Pick<TargetRecord, "id" | "handle">;
  posts: readonly StoredTargetPost[];
  attemptedAt: string;
  notBefore?: string;
  afterEnqueue?: () => (() => void) | null;
}): Promise<InternalDeliveryResult> {
  const result: InternalDeliveryResult = {
    queued: 0,
    skipped: 0,
    filtered: 0,
    suppressed: 0,
  };
  const deliverablePosts = [];
  for (const post of input.posts) {
    if (input.notBefore !== undefined && !isOnOrAfter(post.createdAt, input.notBefore)) {
      result.suppressed += 1;
      continue;
    }
    deliverablePosts.push({
      source: "internal_graphql" as const,
      sourceRecordId: post.id,
      targetId: input.target.id,
      postId: post.postId,
      postUrl: internalPostUrl(input.target.handle, post),
      createdAt: post.createdAt,
      kinds: kindsFromTypesJson(post.typesJson),
      mediaTypes: mediaTypesFromJson(post.mediaTypesJson),
      reobserved: !post.isNew,
    });
  }
  noteActivity(`delivery.deliverBatch ${input.target.handle}`);
  const attempt = await input.delivery.deliverBatch(
    deliverablePosts,
    input.attemptedAt,
    input.afterEnqueue,
  );
  result.queued += attempt.queued;
  result.skipped += attempt.skipped;
  result.filtered += attempt.filtered;
  return result;
}

/** X の投稿時刻は秒までなので、境界も秒に切り捨てる。切り捨てないと、境界と同じ秒の、境界より後の投稿を捨てる。 */
function isOnOrAfter(value: string | null, boundary: string): boolean {
  if (value === null) return false;
  const valueMs = new Date(value).getTime();
  const boundaryMs = Math.floor(new Date(boundary).getTime() / 1000) * 1000;
  return Number.isFinite(valueMs) && Number.isFinite(boundaryMs) && valueMs >= boundaryMs;
}

/**
 * リポストは元投稿の URL を送る。通知主体側の投稿 ID は重複排除にだけ使う。
 * 元投稿者のハンドルが取れなかった場合だけ、投稿者に依存しない /i/web/status/ 形式に落とす。
 */
export function internalPostUrl(
  targetHandle: string,
  post: {
    postId: string;
    typesJson: string;
    referencedPostIdsJson: string;
    referencedAuthorHandle: string | null;
  },
): string {
  const types = JSON.parse(post.typesJson) as unknown;
  const referencedPostIds = JSON.parse(post.referencedPostIdsJson) as unknown;
  if (
    Array.isArray(types) &&
    types.includes("repost") &&
    Array.isArray(referencedPostIds) &&
    typeof referencedPostIds[0] === "string"
  ) {
    return post.referencedAuthorHandle === null
      ? `https://x.com/i/web/status/${referencedPostIds[0]}`
      : `https://x.com/${post.referencedAuthorHandle}/status/${referencedPostIds[0]}`;
  }
  return `https://x.com/${targetHandle}/status/${post.postId}`;
}

function completionFromSummary(summary: InternalPollSummary): PollCompletion {
  const rateLimit = readRateLimit(summary);
  if (summary.responseStatus === 429) {
    return { outcome: "rate_limited", ...(rateLimit === undefined ? {} : { rateLimit }) };
  }
  if (summary.error !== null || summary.parseError !== null) {
    return { outcome: "error", ...(rateLimit === undefined ? {} : { rateLimit }) };
  }
  return {
    outcome: summary.newPostCount > 0 ? "items" : "empty",
    ...(rateLimit === undefined ? {} : { rateLimit }),
  };
}

function readRateLimit(summary: InternalPollSummary): RateLimitSnapshot | undefined {
  if (summary.rateLimitRemaining === null || summary.rateLimitResetAt === null) return undefined;
  const resetAtMs = new Date(summary.rateLimitResetAt).getTime();
  if (!Number.isFinite(resetAtMs)) return undefined;
  return { remaining: summary.rateLimitRemaining, resetAtMs };
}
