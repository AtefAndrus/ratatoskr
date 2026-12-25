import type { InternalTimelineFetchResult } from "../../src/x/internalGraphql";
import type { InternalTimelinePost } from "../../src/x/internalPosts";

export function timelinePost(fields: Partial<InternalTimelinePost> = {}): InternalTimelinePost {
  return {
    postId: "500",
    createdAt: "2026-09-05T00:00:00.000Z",
    authorUserId: "42",
    authorHandle: "example",
    authorDisplayName: null,
    types: ["original"],
    referencedPostIds: [],
    referencedAuthorHandle: null,
    mediaTypes: [],
    rawResult: {},
    ...fields,
  };
}

/**
 * 投稿を含まない、成功した取得の結果。確認したい項目だけを渡して上書きする。
 * `posts` を渡しても投稿枠は増えない。補完を試すときは `regularPostIds` と `unpinnedPostIds` も渡す。
 * `entryPostIds` を渡さなければ、`unpinnedPostIds` の投稿が 1 件ずつのエントリとして並ぶとみなす。
 */
export function timelineResult(
  fields: Partial<InternalTimelineFetchResult> = {},
): InternalTimelineFetchResult {
  return {
    fetchedAt: "2026-09-05T00:00:00.000Z",
    completedAt: "2026-09-05T00:00:00.500Z",
    queryId: "q",
    endpoint: "https://x.com/i/api/graphql/q/UserTweetsAndReplies",
    variables: {},
    features: {},
    transactionId: null,
    responseStatus: 200,
    responseText: "{}",
    rateLimitLimit: 50,
    rateLimitRemaining: 49,
    rateLimitResetAt: null,
    error: null,
    parseError: null,
    regularPostIds: [],
    unpinnedPostIds: [],
    entryPostIds: (fields.unpinnedPostIds ?? []).map((postId) => [postId]),
    hasUnknownEntries: false,
    bottomCursor: null,
    posts: [],
    ...fields,
  };
}
