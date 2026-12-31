import { errorText } from "../utils/errorText";
import { logger } from "../utils/logger";
import { metrics } from "../utils/metrics";
import { generateClientTransactionId, type TransactionPair } from "./clientTransactionId";
import { type XSessionCredentials, xSessionHeaders } from "./credentials";
import type { InternalGraphqlConfiguration, OperationName } from "./internalGraphqlConfiguration";
import {
  extractTimelinePage,
  extractTweetResult,
  type InternalTimelinePost,
} from "./internalPosts";
import { requestSignal } from "./requestSignal";

interface InternalGraphqlResponse {
  fetchedAt: string;
  completedAt: string;
  queryId: string;
  endpoint: string;
  variables: Record<string, unknown>;
  features: Record<string, boolean>;
  transactionId: string | null;
  responseStatus: number | null;
  responseText: string | null;
  rateLimitLimit: number | null;
  rateLimitRemaining: number | null;
  rateLimitResetAt: string | null;
  error: string | null;
}

export interface InternalTimelineFetchResult extends InternalGraphqlResponse {
  parseError: string | null;
  posts: InternalTimelinePost[];
  regularPostIds: string[];
  entryPostIds: string[][];
  unpinnedPostIds: string[];
  hasUnknownEntries: boolean;
  bottomCursor: string | null;
}

export interface InternalTweetLookupResult extends InternalGraphqlResponse {
  parseError: string | null;
  post: InternalTimelinePost | null;
}

export interface InternalTimelineTarget {
  userId: string;
  handle: string;
}

/**
 * X が 404 で拒否した transaction pair。辞書には X が受け付けなくなった pair が混ざることがあり、
 * それを引いた要求だけが失敗し続けるので、設定を取り直して pair 一覧が替わるまで選ばない。
 * pair 一覧の配列を鍵にするのは、受信アカウントごとのクライアントが同じ設定を共有し、
 * 1 台が見つけた pair を全員が避けられるようにするため。
 * 操作ごとに分けるのは、片方の操作の query ID だけが失効して全 pair が 404 になったとき、
 * 下の全部戻す処理がもう一方の操作で外した pair まで戻さないようにするため。
 */
const rejectedPairs = new WeakMap<
  readonly TransactionPair[],
  Map<OperationName, Set<TransactionPair>>
>();

function rejectedPairsFor(
  pairs: readonly TransactionPair[],
  operation: OperationName,
): Set<TransactionPair> {
  let byOperation = rejectedPairs.get(pairs);
  if (byOperation === undefined) {
    byOperation = new Map();
    rejectedPairs.set(pairs, byOperation);
  }
  let rejected = byOperation.get(operation);
  if (rejected === undefined) {
    rejected = new Set();
    byOperation.set(operation, rejected);
  }
  return rejected;
}

function choosePair(
  pairs: readonly TransactionPair[],
  operation: OperationName,
  random: () => number,
): TransactionPair {
  const rejected = rejectedPairsFor(pairs, operation);
  const candidates = pairs.filter((candidate) => !rejected.has(candidate));
  return candidates[Math.floor(random() * candidates.length)]!;
}

function rejectPair(
  pairs: readonly TransactionPair[],
  operation: OperationName,
  pair: TransactionPair,
): void {
  const rejected = rejectedPairsFor(pairs, operation);
  if (rejected.has(pair)) return;
  rejected.add(pair);
  metrics.increment("internal.pair_rejected");
  // すべての pair が拒否されたなら、404 の原因は pair ではなく query ID の失効などなので、外さずに全部へ戻す。
  // 外したままにすると選べる pair が無くなり、設定を取り直すまで取得を止めることになる。
  if (rejected.size >= pairs.length) rejected.clear();
  logger.warn("Transaction pair rejected", {
    operation,
    verification: pair.verification.slice(0, 16),
    rejected: rejected.size,
    pairs: pairs.length,
  });
}

export class XInternalGraphqlClient {
  constructor(
    private readonly credentials: XSessionCredentials,
    private readonly configuration:
      | InternalGraphqlConfiguration
      | (() => Promise<InternalGraphqlConfiguration>),
    private readonly fetchImplementation: typeof fetch = fetch,
    private readonly random: () => number = Math.random,
  ) {}

  async fetchUserTweetsAndReplies(
    target: InternalTimelineTarget,
    bottomCursor?: string,
    signal?: AbortSignal,
  ): Promise<InternalTimelineFetchResult> {
    const response = await this.request({
      operation: "UserTweetsAndReplies",
      signal,
      variables: {
        userId: target.userId,
        count: 20,
        includePromotedContent: false,
        withCommunity: true,
        withVoice: true,
        withV2Timeline: true,
        ...(bottomCursor === undefined ? {} : { cursor: bottomCursor }),
      },
      fieldToggles: { withArticlePlainText: false },
      referer: `https://x.com/${target.handle}/with_replies`,
    });
    let posts: InternalTimelinePost[] = [];
    let regularPostIds: string[] = [];
    let entryPostIds: string[][] = [];
    let unpinnedPostIds: string[] = [];
    let hasUnknownEntries = true;
    let parsedBottomCursor: string | null = null;
    let parseError: string | null = null;
    if (response.error === null && response.responseText !== null) {
      try {
        const page = extractTimelinePage(JSON.parse(response.responseText));
        posts = page.posts;
        regularPostIds = page.regularPostIds;
        entryPostIds = page.entryPostIds;
        unpinnedPostIds = page.unpinnedPostIds;
        hasUnknownEntries = page.hasUnknownEntries;
        parsedBottomCursor = page.bottomCursor;
      } catch (failure) {
        parseError = errorText(failure);
      }
    }
    return {
      ...response,
      parseError,
      posts,
      regularPostIds,
      entryPostIds,
      unpinnedPostIds,
      hasUnknownEntries,
      bottomCursor: parsedBottomCursor,
    };
  }

  /** 投稿 1 件を引いて種別を確定する。Web Push では通常投稿と引用を区別できないときに使う。 */
  async fetchTweetResult(postId: string): Promise<InternalTweetLookupResult> {
    const response = await this.request({
      operation: "TweetResultByRestId",
      variables: {
        tweetId: postId,
        withCommunity: false,
        includePromotedContent: false,
        withVoice: false,
      },
      fieldToggles: { withArticlePlainText: false },
      referer: `https://x.com/i/web/status/${postId}`,
    });
    let post: InternalTimelinePost | null = null;
    let parseError: string | null = null;
    if (response.error === null && response.responseText !== null) {
      try {
        post = extractTweetResult(JSON.parse(response.responseText));
        if (post === null) parseError = "応答に投稿が含まれていません";
      } catch (failure) {
        parseError = errorText(failure);
      }
    }
    return { ...response, parseError, post };
  }

  private async loadConfiguration(signal?: AbortSignal): Promise<InternalGraphqlConfiguration> {
    signal?.throwIfAborted();
    if (typeof this.configuration !== "function") return this.configuration;
    if (!signal) return this.configuration();

    // 設定取得は他の受信アカウントと共有するため、停止した呼び出しだけ待機を抜ける。
    const aborted = Promise.withResolvers<never>();
    const onAbort = () => aborted.reject(signal.reason);
    signal.addEventListener("abort", onAbort);
    try {
      return await Promise.race([this.configuration(), aborted.promise]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  private async request(input: {
    signal?: AbortSignal;
    operation: OperationName;
    variables: Record<string, unknown>;
    fieldToggles: Record<string, boolean>;
    referer: string;
  }): Promise<InternalGraphqlResponse> {
    const fetchedAt = new Date().toISOString();
    const configuration = await this.loadConfiguration(input.signal);
    input.signal?.throwIfAborted();
    const operation = configuration.operations[input.operation];
    const url = new URL(`/i/api/graphql/${operation.queryId}/${input.operation}`, "https://x.com");
    url.searchParams.set("variables", JSON.stringify(input.variables));
    url.searchParams.set("features", JSON.stringify(operation.features));
    url.searchParams.set("fieldToggles", JSON.stringify(input.fieldToggles));
    const pair = choosePair(configuration.pairs, input.operation, this.random);
    let transactionId: string | null = null;
    let responseStatus: number | null = null;
    let responseText: string | null = null;
    let rateLimitLimit: number | null = null;
    let rateLimitRemaining: number | null = null;
    let rateLimitResetAt: string | null = null;
    let error: string | null = null;
    try {
      transactionId = await generateClientTransactionId("GET", url.pathname, pair);
      input.signal?.throwIfAborted();
      const response = await this.fetchImplementation(url, {
        redirect: "error",
        headers: {
          ...xSessionHeaders(this.credentials),
          Accept: "application/json",
          Referer: input.referer,
          "x-client-transaction-id": transactionId,
        },
        signal: requestSignal(input.signal),
      });
      responseStatus = response.status;
      // 転送先の 404 は、この要求に付けた transaction ID を X が拒否したことを示さないので数えない。
      if (response.status === 404 && !response.redirected) {
        rejectPair(configuration.pairs, input.operation, pair);
      }
      responseText = await response.text();
      rateLimitLimit = parseIntegerHeader(response.headers.get("x-rate-limit-limit"));
      rateLimitRemaining = parseIntegerHeader(response.headers.get("x-rate-limit-remaining"));
      rateLimitResetAt = parseResetHeader(response.headers.get("x-rate-limit-reset"));
      if (!response.ok) error = `X内部GraphQL APIがHTTP ${response.status}を返しました`;
    } catch (requestFailure) {
      input.signal?.throwIfAborted();
      error = errorText(requestFailure);
    }
    return {
      fetchedAt,
      completedAt: new Date().toISOString(),
      queryId: operation.queryId,
      endpoint: url.toString(),
      variables: input.variables,
      features: operation.features,
      transactionId,
      responseStatus,
      responseText,
      rateLimitLimit,
      rateLimitRemaining,
      rateLimitResetAt,
      error,
    };
  }
}

function parseIntegerHeader(value: string | null): number | null {
  if (value === null || !/^\d+$/.test(value)) return null;
  return Number(value);
}

function parseResetHeader(value: string | null): string | null {
  const seconds = parseIntegerHeader(value);
  if (seconds === null) return null;
  return new Date(seconds * 1_000).toISOString();
}
