import type { MediaTypes } from "../mediaFilter";
import { isObject } from "../utils/isObject";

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
  mediaTypes: MediaTypes;
  rawResult: unknown;
}

export interface InternalTimelinePage {
  posts: InternalTimelinePost[];
  regularPostIds: string[];
  /**
   * 固定投稿以外の投稿枠の投稿 ID。本文ではなく entryId (`tweet-<id>`、`...-tweet-<id>`) から取る。
   * 本文から取ると、削除済みや閲覧不可の投稿の表し方が変わるたびに枠を数え落とし、補完を早く止めるため。
   */
  unpinnedPostIds: string[];
  /** `unpinnedPostIds` をエントリごとに分けたもの。既にあるモジュールへ後から足す命令の投稿は含まない。会話のモジュールは、複数の投稿で 1 つのエントリになる。 */
  entryPostIds: string[][];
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
  const entryPostIds: string[][] = [];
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
      if (pinned) continue;
      if (isRegularTimelineEntry(entry)) regularResults.push(...entryResults);
      const entrySlots: EntrySlots = { postIds: new Set(), hasUnknown: false };
      collectEntrySlots(entry, entrySlots);
      if (entrySlots.postIds.size > 0) entryPostIds.push([...entrySlots.postIds]);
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
    entryPostIds,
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
  const author = readAuthor(result);
  const referencedPostIds = types.includes("repost")
    ? [readNestedRestId(legacy.retweeted_status_result)]
    : [legacy.in_reply_to_status_id_str, readNestedRestId(result.quoted_status_result)];
  return {
    postId: result.rest_id,
    createdAt: parseXDate(legacy.created_at),
    authorUserId: typeof legacy.user_id_str === "string" ? legacy.user_id_str : null,
    authorHandle: author.handle,
    authorDisplayName: author.displayName,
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
  return isObject(result) ? readAuthor(result).handle : null;
}

function readAuthor(result: Record<string, unknown>): {
  handle: string | null;
  displayName: string | null;
} {
  const userResults = isObject(result.core) ? result.core.user_results : null;
  const user = isObject(userResults) && isObject(userResults.result) ? userResults.result : null;
  const core = isObject(user?.core) ? user.core : null;
  const legacy = isObject(user?.legacy) ? user.legacy : null;
  return {
    handle: readFirstString(core?.screen_name, legacy?.screen_name)?.toLowerCase() ?? null,
    displayName: readFirstString(core?.name, legacy?.name),
  };
}

function readNestedRestId(value: unknown): string | null {
  if (!isObject(value)) return null;
  const result = unwrapTweetResult(value.result);
  return isObject(result) && typeof result.rest_id === "string" ? result.rest_id : null;
}

function parseXDate(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function readFirstString(...values: unknown[]): string | null {
  return values.find((value): value is string => typeof value === "string") ?? null;
}
