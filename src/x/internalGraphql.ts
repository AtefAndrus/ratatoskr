import { logger } from "../utils/logger";
import { metrics } from "../utils/metrics";
import {
  generateClientTransactionId,
  parseTransactionPairs,
  type TransactionPair,
} from "./clientTransactionId";
import { normalizeBearer, type XSessionCredentials } from "./credentials";

const API_DOCUMENT_URL =
  "https://raw.githubusercontent.com/fa0311/TwitterInternalAPIDocument/refs/heads/develop/docs/json/API.json";
const TRANSACTION_PAIRS_URL =
  "https://raw.githubusercontent.com/fa0311/x-client-transaction-pair-dict/refs/heads/main/pair.json";

export const OPERATION_NAMES = ["UserTweetsAndReplies", "TweetResultByRestId"] as const;
export type OperationName = (typeof OPERATION_NAMES)[number];

export type InternalPostType = "original" | "reply" | "quote" | "repost";

export interface InternalTimelinePost {
  postId: string;
  createdAt: string | null;
  authorUserId: string | null;
  authorHandle: string | null;
  /** 投稿者の表示名。リポストではリポストした側のもの。 */
  authorDisplayName: string | null;
  types: InternalPostType[];
  referencedPostIds: string[];
  /** リポストのとき、元投稿の投稿者ハンドル。URL を通常投稿と同じ形にするために使う。 */
  referencedAuthorHandle: string | null;
  /**
   * 添付メディアの種別 (photo / video / animated_gif)。
   * 添付が無ければ空配列で、判定材料が読めなければ null。
   */
  mediaTypes: readonly string[] | null;
  rawResult: unknown;
}

export interface InternalGraphqlOperation {
  queryId: string;
  features: Record<string, boolean>;
}

export interface InternalGraphqlConfiguration {
  operations: Record<OperationName, InternalGraphqlOperation>;
  pairs: TransactionPair[];
}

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

export interface ExchangeRecorder {
  (exchange: {
    source: string;
    occurredAt: string;
    method: string;
    url: string;
    responseStatus: number | null;
    responseText: string | null;
    error: string | null;
  }): void;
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
  ): Promise<InternalTimelineFetchResult> {
    const response = await this.request({
      operation: "UserTweetsAndReplies",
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
    let unpinnedPostIds: string[] = [];
    let hasUnknownEntries = true;
    let parsedBottomCursor: string | null = null;
    let parseError: string | null = null;
    if (response.error === null && response.responseText !== null) {
      try {
        const page = extractTimelinePage(JSON.parse(response.responseText));
        posts = page.posts;
        regularPostIds = page.regularPostIds;
        unpinnedPostIds = page.unpinnedPostIds;
        hasUnknownEntries = page.hasUnknownEntries;
        parsedBottomCursor = page.bottomCursor;
      } catch (failure) {
        parseError = errorMessage(failure);
      }
    }
    return {
      ...response,
      parseError,
      posts,
      regularPostIds,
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
        parseError = errorMessage(failure);
      }
    }
    return { ...response, parseError, post };
  }

  private async request(input: {
    operation: OperationName;
    variables: Record<string, unknown>;
    fieldToggles: Record<string, boolean>;
    referer: string;
  }): Promise<InternalGraphqlResponse> {
    const fetchedAt = new Date().toISOString();
    const configuration =
      typeof this.configuration === "function" ? await this.configuration() : this.configuration;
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
      const response = await this.fetchImplementation(url, {
        headers: {
          Accept: "application/json",
          Authorization: normalizeBearer(this.credentials.bearerToken),
          Cookie: `auth_token=${this.credentials.authToken}; ct0=${this.credentials.csrfToken}`,
          Origin: "https://x.com",
          Referer: input.referer,
          "x-client-transaction-id": transactionId,
          "x-csrf-token": this.credentials.csrfToken,
          "x-twitter-active-user": "yes",
          "x-twitter-auth-type": "OAuth2Session",
          "x-twitter-client-language": "ja",
        },
        signal: AbortSignal.timeout(20_000),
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
      error = errorMessage(requestFailure);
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

export async function loadInternalGraphqlConfiguration(
  recordExchange: ExchangeRecorder,
  fetchImplementation: typeof fetch = fetch,
): Promise<InternalGraphqlConfiguration> {
  const apiDocument = await fetchSource(
    recordExchange,
    fetchImplementation,
    "x_internal_api_document",
    API_DOCUMENT_URL,
  );
  const transactionPairs = await fetchSource(
    recordExchange,
    fetchImplementation,
    "x_transaction_pairs",
    TRANSACTION_PAIRS_URL,
  );
  const document = JSON.parse(apiDocument) as unknown;
  const operations = Object.fromEntries(
    OPERATION_NAMES.map((name) => [name, readOperation(document, name)]),
  ) as Record<OperationName, InternalGraphqlOperation>;
  return { operations, pairs: parseTransactionPairs(JSON.parse(transactionPairs)) };
}

export function extractTimelinePosts(payload: unknown): InternalTimelinePost[] {
  return extractTimelinePage(payload).posts;
}

export interface InternalTimelinePage {
  posts: InternalTimelinePost[];
  regularPostIds: string[];
  /**
   * 固定投稿以外の投稿枠の投稿 ID。本文ではなく entryId (`tweet-<id>`、`...-tweet-<id>`) から取る。
   * 本文から取ると、削除済みや閲覧不可の投稿の表し方が変わるたびに枠を数え落とし、補完を早く止めるため。
   */
  unpinnedPostIds: string[];
  /** 投稿枠ともカーソルとも投稿を持たないモジュールとも判別できないエントリや命令があった。 */
  hasUnknownEntries: boolean;
  bottomCursor: string | null;
}

export function extractTimelinePage(payload: unknown): InternalTimelinePage {
  assertNoApiErrors(payload);
  const instructions = readTimelineInstructions(payload);
  if (instructions === null) throw new Error("応答に正常なタイムライン構造がありません");
  const results: unknown[] = [];
  const regularResults: unknown[] = [];
  const slots: EntrySlots = { postIds: new Set(), hasUnknown: false };
  let bottomCursor: string | null = null;
  let sawBottomCursor = false;
  for (const instruction of instructions) {
    if (!isObject(instruction)) continue;
    const pinned = instruction.type === "TimelinePinEntry";
    if (!pinned) collectInstructionSlots(instruction, slots);
    const entries: unknown[] = [];
    if (instruction.entry !== undefined) entries.push(instruction.entry);
    if (Array.isArray(instruction.entries)) entries.push(...instruction.entries);
    for (const entry of entries) {
      if (!isObject(entry)) continue;
      const cursor = readBottomCursor(entry);
      if (cursor.found) {
        sawBottomCursor = true;
        if (cursor.value === null) throw new Error("Bottomカーソルの値が不正です");
        bottomCursor = cursor.value;
      }
      const entryResults: unknown[] = [];
      collectEntryResults(entry.content, entryResults);
      results.push(...entryResults);
      if (!pinned && isRegularTimelineEntry(entry)) regularResults.push(...entryResults);
    }
  }
  const posts = new Map<string, InternalTimelinePost>();
  for (const raw of results) {
    const post = classifyTweetResult(raw);
    if (post !== null) posts.set(post.postId, post);
  }
  const regularPostIds = new Set<string>();
  for (const raw of regularResults) {
    const post = classifyTweetResult(raw);
    if (post !== null) regularPostIds.add(post.postId);
  }
  return {
    posts: [...posts.values()],
    regularPostIds: [...regularPostIds],
    unpinnedPostIds: [...slots.postIds],
    hasUnknownEntries: slots.hasUnknown,
    bottomCursor: sawBottomCursor ? bottomCursor : null,
  };
}

interface EntrySlots {
  postIds: Set<string>;
  hasUnknown: boolean;
}

const POST_SLOT_ENTRY_ID = /(?:^|-)tweet-(\d+)$/;

function collectInstructionSlots(instruction: Record<string, unknown>, slots: EntrySlots): void {
  for (const [key, value] of Object.entries(instruction)) {
    if (key === "type") continue;
    if (key === "entries" && Array.isArray(value)) {
      for (const entry of value) collectEntrySlots(entry, slots);
    } else if (key === "entry") {
      collectEntrySlots(value, slots);
    } else if (key === "moduleItems" && Array.isArray(value)) {
      for (const item of value) collectEntrySlots(item, slots);
    } else if (key !== "moduleEntryId") {
      slots.hasUnknown = true;
    }
  }
}

function collectEntrySlots(entry: unknown, slots: EntrySlots): void {
  if (!isObject(entry) || typeof entry.entryId !== "string") {
    slots.hasUnknown = true;
    return;
  }
  const entryId = entry.entryId;
  if (entryId.startsWith("cursor-") || entryId.startsWith("who-to-follow-")) return;
  const postSlot = POST_SLOT_ENTRY_ID.exec(entryId);
  if (postSlot !== null) {
    slots.postIds.add(postSlot[1]!);
    return;
  }
  const items = isObject(entry.content) ? entry.content.items : undefined;
  if (Array.isArray(items)) {
    for (const item of items) collectEntrySlots(item, slots);
    return;
  }
  slots.hasUnknown = true;
}

/** TweetResultByRestId の応答 (`data.tweetResult.result`) から投稿 1 件を取り出す。 */
export function extractTweetResult(payload: unknown): InternalTimelinePost | null {
  if (!isObject(payload) || !isObject(payload.data) || !isObject(payload.data.tweetResult)) {
    return null;
  }
  return classifyTweetResult(payload.data.tweetResult.result);
}

/** 投稿の生 JSON から ID、投稿者、種別 (通常/返信/引用/リポスト) を読み取る。 */
export function classifyTweetResult(raw: unknown): InternalTimelinePost | null {
  const result = unwrapTweetResult(raw);
  if (!isObject(result) || typeof result.rest_id !== "string") return null;
  const legacy = isObject(result.legacy) ? result.legacy : null;
  if (legacy === null) return null;
  const types: InternalPostType[] = [];
  if (isObject(legacy.retweeted_status_result)) {
    types.push("repost");
  } else {
    if (typeof legacy.in_reply_to_status_id_str === "string") types.push("reply");
    if (legacy.is_quote_status === true || isObject(result.quoted_status_result)) {
      types.push("quote");
    }
  }
  if (types.length === 0) types.push("original");
  const core = isObject(result.core) ? result.core : null;
  const userResult =
    core !== null && isObject(core.user_results) && isObject(core.user_results.result)
      ? core.user_results.result
      : null;
  const userLegacy = userResult !== null && isObject(userResult.legacy) ? userResult.legacy : null;
  const userCore = userResult !== null && isObject(userResult.core) ? userResult.core : null;
  const referencedPostIds = types.includes("repost")
    ? [readNestedRestId(legacy.retweeted_status_result)]
    : [legacy.in_reply_to_status_id_str, readNestedRestId(result.quoted_status_result)];
  return {
    postId: result.rest_id,
    createdAt: parseXDate(legacy.created_at),
    authorUserId: typeof legacy.user_id_str === "string" ? legacy.user_id_str : null,
    authorHandle:
      readFirstString(userCore?.screen_name, userLegacy?.screen_name)?.toLowerCase() ?? null,
    authorDisplayName: readFirstString(userCore?.name, userLegacy?.name),
    types,
    referencedPostIds: [
      ...new Set(referencedPostIds.filter((value): value is string => typeof value === "string")),
    ],
    referencedAuthorHandle: types.includes("repost")
      ? readNestedAuthorHandle(legacy.retweeted_status_result)
      : null,
    // 引用では quoted_status_result を見ない。引用元の添付は引用者が出したものではないため。
    mediaTypes: types.includes("repost")
      ? readNestedMediaTypes(legacy.retweeted_status_result)
      : readMediaTypes(legacy),
    rawResult: raw,
  };
}

/**
 * 添付メディアの種別を読む。
 * entities.media には 1 枚目しか入らないので extended_entities を見る。
 * 添付が無い投稿には extended_entities 自体が無いので、欠落は空配列とする。
 * 一方、構造があるのに読めない場合は null を返す。添付が無いと確定したわけではないため。
 */
function readMediaTypes(legacy: Record<string, unknown>): string[] | null {
  if (legacy.extended_entities === undefined) return [];
  if (!isObject(legacy.extended_entities)) return null;
  const media = legacy.extended_entities.media;
  if (media === undefined) return [];
  if (!Array.isArray(media)) return null;
  const types: string[] = [];
  for (const entry of media) {
    if (!isObject(entry) || typeof entry.type !== "string") return null;
    types.push(entry.type);
  }
  return types;
}

/**
 * リポストの元投稿から添付メディアの種別を読む。
 * リポストは中身が元投稿そのものなので、リポスト自身の legacy には添付が入らない。
 * 元投稿を展開できなければ null を返す。添付が無いと確定したわけではないため。
 */
function readNestedMediaTypes(value: unknown): string[] | null {
  if (!isObject(value)) return null;
  const result = unwrapTweetResult(value.result);
  if (!isObject(result) || !isObject(result.legacy)) return null;
  return readMediaTypes(result.legacy);
}

function readTimelineInstructions(payload: unknown): unknown[] | null {
  if (!isObject(payload) || !isObject(payload.data) || !isObject(payload.data.user)) return null;
  const result = isObject(payload.data.user.result) ? payload.data.user.result : null;
  if (result === null) return null;
  const timeline = isObject(result.timeline)
    ? result.timeline
    : isObject(result.timeline_v2)
      ? result.timeline_v2
      : null;
  if (
    timeline === null ||
    !isObject(timeline.timeline) ||
    !Array.isArray(timeline.timeline.instructions)
  ) {
    return null;
  }
  return timeline.timeline.instructions;
}

function assertNoApiErrors(payload: unknown): void {
  if (!isObject(payload) || !Array.isArray(payload.errors) || payload.errors.length === 0) return;
  const messages = payload.errors.map((value) => {
    if (!isObject(value)) return "unknown";
    const code =
      typeof value.code === "number" || typeof value.code === "string" ? value.code : null;
    const message = typeof value.message === "string" ? value.message : "unknown";
    return code === null ? message : `${code}: ${message}`;
  });
  throw new Error(`X内部GraphQL APIエラー: ${messages.join(", ")}`);
}

function readBottomCursor(entry: Record<string, unknown>): {
  found: boolean;
  value: string | null;
} {
  const content = isObject(entry.content) ? entry.content : null;
  if (content === null || content.cursorType !== "Bottom") return { found: false, value: null };
  return {
    found: true,
    value: typeof content.value === "string" && content.value.length > 0 ? content.value : null,
  };
}

function isRegularTimelineEntry(entry: Record<string, unknown>): boolean {
  if (typeof entry.entryId === "string" && entry.entryId.startsWith("tweet-")) return true;
  const content = isObject(entry.content) ? entry.content : null;
  return content?.entryType === "TimelineTimelineItem";
}

function collectEntryResults(value: unknown, output: unknown[]): void {
  if (Array.isArray(value)) {
    for (const item of value) collectEntryResults(item, output);
    return;
  }
  if (!isObject(value)) return;
  if (isObject(value.tweet_results) && value.tweet_results.result !== undefined) {
    output.push(value.tweet_results.result);
    return;
  }
  for (const child of Object.values(value)) collectEntryResults(child, output);
}

function unwrapTweetResult(value: unknown): unknown {
  if (isObject(value) && isObject(value.tweet)) return value.tweet;
  return value;
}

function readNestedAuthorHandle(value: unknown): string | null {
  if (!isObject(value)) return null;
  const result = unwrapTweetResult(value.result);
  if (!isObject(result) || !isObject(result.core)) return null;
  const userResults = result.core.user_results;
  const user = isObject(userResults) && isObject(userResults.result) ? userResults.result : null;
  if (user === null) return null;
  const userCore = isObject(user.core) ? user.core : null;
  const userLegacy = isObject(user.legacy) ? user.legacy : null;
  return readFirstString(userCore?.screen_name, userLegacy?.screen_name)?.toLowerCase() ?? null;
}

function readNestedRestId(value: unknown): string | null {
  if (!isObject(value)) return null;
  const result = unwrapTweetResult(value.result);
  return isObject(result) && typeof result.rest_id === "string" ? result.rest_id : null;
}

/**
 * query ID と feature 一覧、transaction ID の素材を外部リポジトリから取得し、TTL 付きでキャッシュする。
 * X 側の変更に追従できるよう、失敗時は前回の値を使い続けて次回また取り直す。
 */
export class InternalGraphqlConfigurationProvider {
  private cached: { value: InternalGraphqlConfiguration; loadedAtMs: number } | null = null;
  private inflight: Promise<InternalGraphqlConfiguration> | null = null;

  constructor(
    private readonly recordExchange: ExchangeRecorder,
    private readonly ttlMs = 6 * 60 * 60_000,
    private readonly fetchImplementation: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  async get(): Promise<InternalGraphqlConfiguration> {
    if (this.cached !== null && this.now() - this.cached.loadedAtMs < this.ttlMs) {
      return this.cached.value;
    }
    if (this.inflight === null) {
      this.inflight = loadInternalGraphqlConfiguration(
        this.recordExchange,
        this.fetchImplementation,
      )
        .then((value) => {
          this.cached = { value, loadedAtMs: this.now() };
          return value;
        })
        .catch((error: unknown) => {
          if (this.cached !== null) {
            this.cached = { value: this.cached.value, loadedAtMs: this.now() };
            return this.cached.value;
          }
          throw error;
        })
        .finally(() => {
          this.inflight = null;
        });
    }
    return await this.inflight;
  }
}

async function fetchSource(
  recordExchange: ExchangeRecorder,
  fetchImplementation: typeof fetch,
  source: string,
  url: string,
): Promise<string> {
  const occurredAt = new Date().toISOString();
  let status: number | null = null;
  let responseText: string | null = null;
  let error: string | null = null;
  try {
    const response = await fetchImplementation(url, { signal: AbortSignal.timeout(20_000) });
    status = response.status;
    responseText = await response.text();
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return responseText;
  } catch (failure) {
    error = errorMessage(failure);
    throw failure;
  } finally {
    recordExchange({
      source,
      occurredAt,
      method: "GET",
      url,
      responseStatus: status,
      responseText,
      error,
    });
  }
}

function readOperation(document: unknown, name: OperationName): InternalGraphqlOperation {
  if (!isObject(document) || !isObject(document.graphql) || !isObject(document.graphql[name])) {
    throw new Error(`${name}がAPI文書にありません`);
  }
  const operation = document.graphql[name];
  if (typeof operation.queryId !== "string" || !isObject(operation.features)) {
    throw new Error(`${name}のAPI文書形式が不正です`);
  }
  const entries = Object.entries(operation.features);
  if (!entries.every((entry): entry is [string, boolean] => typeof entry[1] === "boolean")) {
    throw new Error(`${name}のfeatures形式が不正です`);
  }
  return { queryId: operation.queryId, features: Object.fromEntries(entries) };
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

function parseXDate(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function readFirstString(...values: unknown[]): string | null {
  return values.find((value): value is string => typeof value === "string") ?? null;
}

function errorMessage(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
