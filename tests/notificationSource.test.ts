import { describe, expect, test } from "bun:test";

import type { TargetRecord } from "../src/db/repositories/targets";
import { resolveNotificationSource } from "../src/pipeline/notificationSource";
import { WebPushPipeline } from "../src/pipeline/webpushPipeline";
import { DeliveryService } from "../src/services/deliveryService";
import {
  addReceiver,
  addTarget,
  createRecordingSender,
  createTestContext,
  recentPostId,
} from "./helpers/database";
import { encryptAes128Gcm, RFC_8291_KEYS } from "./helpers/webpush";

const A = target({ id: 1, userId: "1", handle: "alpha", displayName: "同名" });
const B = target({ id: 2, userId: "2", handle: "bravo", displayName: "同名" });
const C = target({ id: 3, userId: "3", handle: "charlie", displayName: "単独" });

/** `authors` は投稿 ID ごとの投稿者のユーザー ID。無い ID を引くと、投稿者が分からない結果にする。 */
async function resolve(
  notification: {
    postId?: string;
    tagPostId: string | null;
    authorHandle: string | null;
    notificationTitle: string | null;
  },
  authors: Record<string, string> = {},
  targets: readonly TargetRecord[] = [A, B, C],
): Promise<{ source: [string, "repost" | "post"] | null; lookups: string[] }> {
  const lookups: string[] = [];
  const source = await resolveNotificationSource(
    targets,
    { postId: "10", ...notification },
    async (postId) => {
      lookups.push(postId);
      return authors[postId] ?? null;
    },
  );
  return {
    source: source && [source.target.handle, source.isRepost ? "repost" : "post"],
    lookups,
  };
}

describe("通知を起こした監視対象の決定", () => {
  test("名前だけで 1 つに決まる通知は、投稿を引かない", async () => {
    for (const [tagPostId, authorHandle, expected] of [
      ["10", "charlie", "post"],
      [null, "charlie", "post"],
      ["10", null, "post"],
      ["20", "someone", "repost"],
      ["20", "charlie", "repost"],
    ] as const) {
      expect(await resolve({ tagPostId, authorHandle, notificationTitle: "単独" })).toEqual({
        source: ["charlie", expected],
        lookups: [],
      });
    }
  });

  test("表示名が重なるときは、ユーザー名が一致しても、通知を起こした投稿の投稿者で決める", async () => {
    const post = { tagPostId: "10", authorHandle: "alpha", notificationTitle: "同名" };
    expect(await resolve(post, { "10": "2" })).toEqual({
      source: ["bravo", "post"],
      lookups: ["10"],
    });
    const repost = { tagPostId: "20", authorHandle: "alpha", notificationTitle: "同名" };
    expect(await resolve(repost, { "10": "1", "20": "2" })).toEqual({
      source: ["bravo", "repost"],
      lookups: ["20"],
    });
  });

  test("表示名の対象とユーザー名が違う投稿は、改名した本人なら送り、別のアカウントなら結び付けない", async () => {
    const post = { tagPostId: "10", authorHandle: "renamed", notificationTitle: "単独" };
    expect((await resolve(post, { "10": "3" })).source).toEqual(["charlie", "post"]);
    expect((await resolve(post, { "10": "99" })).source).toBeNull();
    expect((await resolve(post)).source).toBeNull();
  });

  test("ユーザー名だけが一致する投稿は、投稿者を確認できたときだけ結び付ける", async () => {
    const post = { tagPostId: "10", authorHandle: "alpha", notificationTitle: "知らない名前" };
    expect((await resolve(post, { "10": "1" })).source).toEqual(["alpha", "post"]);
    expect((await resolve(post, { "10": "99" })).source).toBeNull();
    expect((await resolve(post)).source).toBeNull();
  });

  test("同じユーザー名の監視対象がほかにあれば、表示名が 1 つに一致しても投稿者を確認する", async () => {
    const former = target({ id: 1, userId: "1", handle: "shared", displayName: "D" });
    const current = target({ id: 2, userId: "2", handle: "shared", displayName: "E" });
    const post = { tagPostId: "10", authorHandle: "shared", notificationTitle: "D" };
    expect(
      (
        await resolveNotificationSource(
          [former, current],
          { postId: "10", ...post },
          async () => "2",
        )
      )?.target.userId,
    ).toBe("2");
    const repost = { tagPostId: "20", authorHandle: "someone", notificationTitle: "D" };
    expect(
      (
        await resolveNotificationSource(
          [former, current],
          { postId: "10", ...repost },
          async () => "2",
        )
      )?.target.userId,
    ).toBe("2");
    expect((await resolve(repost, {}, [former, current])).source).toBeNull();
  });

  test("tag の無い通知は、URL の投稿者が監視対象ならその投稿、違えば表示名の対象のリポストとする", async () => {
    const mismatched = { tagPostId: null, authorHandle: "renamed", notificationTitle: "単独" };
    expect((await resolve(mismatched, { "10": "3" })).source).toEqual(["charlie", "post"]);
    expect((await resolve(mismatched, { "10": "1" })).source).toEqual(["alpha", "post"]);
    expect((await resolve(mismatched, { "10": "99" })).source).toEqual(["charlie", "repost"]);
    expect((await resolve(mismatched)).source).toBeNull();
    const withoutHandle = { tagPostId: null, authorHandle: null, notificationTitle: "単独" };
    expect((await resolve(withoutHandle, { "10": "1" })).source).toEqual(["alpha", "post"]);
    for (const notificationTitle of ["同名", null]) {
      const undecided = { tagPostId: null, authorHandle: "alpha", notificationTitle };
      expect((await resolve(undecided, { "10": "1" })).source).toEqual(["alpha", "post"]);
      expect((await resolve(undecided, { "10": "99" })).source).toBeNull();
    }
  });

  test("名前がどの監視対象とも一致しない通知は、投稿を引かない", async () => {
    const other = { tagPostId: "10", authorHandle: "someone", notificationTitle: "知らない名前" };
    expect(await resolve(other, { "10": "1" })).toEqual({ source: null, lookups: [] });
  });
});

describe("表示名が重なる監視対象の Web Push", () => {
  test("投稿者を確認できた監視対象の投稿先にだけ送り、監視を止めた対象と確認できない通知は送らない", async () => {
    const context = createTestContext();
    try {
      const receiverId = addReceiver(context);
      const active = addTarget(context, { userId: "1", handle: "alpha", displayName: "同名" });
      const stopped = addTarget(context, { userId: "2", handle: "bravo", displayName: "同名" });
      context.routes.add({ targetId: active, guildId: "g", channelId: "c" });
      context.targets.setEnabled(stopped, false);
      const originalId = recentPostId();
      const [byActive, byStopped, unknown] = [1_000, 2_000, 3_000].map(recentPostId) as [
        string,
        string,
        string,
      ];
      const sender = createRecordingSender();
      const pipeline = new WebPushPipeline({
        notifications: context.notifications,
        targets: context.targets,
        delivery: new DeliveryService(context.routes, context.deliveries, sender),
        classifyPost: async (postId) => {
          if (postId === unknown) throw new Error("lookup failed");
          return {
            kinds: ["posts"],
            mediaTypes: [],
            authorUserId: postId === byActive ? "1" : "2",
          };
        },
      });

      for (const repostId of [byStopped, unknown, byActive]) {
        expect(
          await pipeline.process({
            receiverId,
            keys: RFC_8291_KEYS,
            notification: {
              rawText: "{}",
              channelId: "channel",
              version: "1",
              headers: { encoding: "aes128gcm" },
              data: await encryptAes128Gcm(
                JSON.stringify({
                  title: "同名",
                  data: { uri: `/original/status/${originalId}`, tag: `tweet-${repostId}` },
                }),
                RFC_8291_KEYS,
              ),
            },
          }),
        ).toBe(100);
      }

      expect(sender.sent).toEqual([`c:https://x.com/original/status/${originalId}`]);
      expect(context.deliveries.listQueueByPostIds([byActive])).toMatchObject([
        { state: "sent", kindsJson: '["reposts"]' },
      ]);
      expect(context.notifications.listRecent(10).map((entry) => entry.targetHandle)).toEqual([
        "alpha",
        null,
        null,
      ]);
    } finally {
      context.db.close();
    }
  });
});

function target(input: Pick<TargetRecord, "id" | "userId" | "handle" | "displayName">) {
  return { ...input, enabled: true, createdAt: "", updatedAt: "" };
}
