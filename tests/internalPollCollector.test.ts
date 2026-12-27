import { afterEach, describe, expect, jest, setSystemTime, test } from "bun:test";

import { BacklogRepository } from "../src/db/repositories/backlog";
import type { StoredTargetPost } from "../src/db/repositories/internalGraphql";
import {
  deliverNewInternalPosts,
  InternalPollCollector,
} from "../src/pipeline/internalPollCollector";
import { DeliveryService } from "../src/services/deliveryService";
import { clearRecentLogs, getRecentLogs } from "../src/utils/logger";
import { AdaptivePollScheduler } from "../src/x/adaptivePollScheduler";
import type { InternalTimelineFetchResult } from "../src/x/internalGraphql";
import {
  addReceiver,
  addTarget,
  createRecordingSender,
  createTestContext,
  setRouteCreatedAt,
  type TestContext,
} from "./helpers/database";
import { timelinePost, timelineResult } from "./helpers/timeline";
import { advanceTimers, flushPromises } from "./helpers/timers";

describe("内部 GraphQL からの Discord 通知", () => {
  test("投稿先の登録前の投稿は送らず、登録後の投稿だけを送る", async () => {
    const context = createTestContext();
    try {
      const target = addTarget(context, { handle: "example" });
      context.routes.add({ targetId: target, guildId: "g", channelId: "discord-channel" });
      setRouteCreatedAt(context, target, "2026-09-04T00:00:30.000Z");
      const sender = createRecordingSender();
      const result = await deliverNewInternalPosts({
        delivery: new DeliveryService(context.routes, context.deliveries, sender),
        target: { id: target, handle: "example" },
        posts: [
          createPost(1, "100", "2026-09-04T00:00:00.000Z"),
          createPost(2, "101", "2026-09-04T00:01:00.000Z"),
        ],
        attemptedAt: "2026-09-04T00:01:10.000Z",
      });

      expect(result).toEqual({ queued: 1, skipped: 0, filtered: 1, suppressed: 0 });
      expect(sender.sent).toEqual(["discord-channel:https://x.com/example/status/101"]);
    } finally {
      context.db.close();
    }
  });

  test("リポストは参照元の投稿 URL を送る", async () => {
    const context = createTestContext();
    try {
      const target = addTarget(context, { handle: "example" });
      context.routes.add({ targetId: target, guildId: "g", channelId: "discord-channel" });
      setRouteCreatedAt(context, target, "2026-09-04T00:00:30.000Z");
      const sender = createRecordingSender();
      const delivery = new DeliveryService(context.routes, context.deliveries, sender);
      await deliverNewInternalPosts({
        delivery,
        target: { id: target, handle: "example" },
        posts: [
          createPost(1, "200", "2026-09-04T00:01:00.000Z", ["repost"], ["199"], "origin_user"),
          createPost(2, "201", "2026-09-04T00:02:00.000Z", ["repost"], ["198"]),
        ],
        attemptedAt: "2026-09-04T00:01:10.000Z",
      });
      await delivery.waitForIdle();
      expect(sender.sent).toEqual([
        "discord-channel:https://x.com/origin_user/status/199",
        "discord-channel:https://x.com/i/web/status/198",
      ]);
    } finally {
      context.db.close();
    }
  });

  test("同じ受信の再観測は重複を記録せず、別受信の初出と未投入の再観測は従来どおり扱う", async () => {
    const context = createTestContext();
    try {
      const receiverA = addReceiver(context, "a");
      const receiverB = addReceiver(context, "b");
      const target = addTarget(context, { userId: "42", handle: "example" });
      context.routes.add({ targetId: target, guildId: "g", channelId: "c" });
      setRouteCreatedAt(context, target, "2026-09-01T00:00:00.000Z");
      const sender = createRecordingSender();
      const delivery = new DeliveryService(context.routes, context.deliveries, sender);
      const observe = (receiverId: number, postIds: string[]) =>
        context.observations.recordObservation(
          {
            receiverId,
            targetId: target,
            fetchedAt: "2026-09-03T00:00:00.000Z",
            completedAt: "2026-09-03T00:00:00.100Z",
            queryId: "q",
            endpoint: "https://x.com/i/api/graphql/q/UserTweetsAndReplies",
            variablesJson: "{}",
            featuresJson: "{}",
            transactionId: null,
            responseStatus: 200,
            responseText: null,
            rateLimitLimit: null,
            rateLimitRemaining: null,
            rateLimitResetAt: null,
            error: null,
            parseError: null,
          },
          postIds.map((postId) => ({
            postId,
            createdAt: "2026-09-02T00:00:00.000Z",
            authorUserId: "42",
            authorHandle: "example",
            typesJson: '["original"]',
            referencedPostIdsJson: "[]",
            referencedAuthorHandle: null,
            mediaTypesJson: "[]",
            rawResultJson: "{}",
            isTargetAuthor: 1,
          })),
        );
      const deliverObserved = async (receiverId: number, postIds: string[]) =>
        await deliverNewInternalPosts({
          delivery,
          target: { id: target, handle: "example" },
          posts: observe(receiverId, postIds).targetPosts,
          attemptedAt: "2026-09-03T00:00:01.000Z",
        });
      const skippedRows = () => context.deliveries.listRecent(100, "skipped_duplicate").length;

      await deliverObserved(receiverA, ["1"]);
      expect(sender.sent).toEqual(["c:https://x.com/example/status/1"]);

      expect(await deliverObserved(receiverA, ["1"])).toMatchObject({ queued: 0, skipped: 1 });
      expect(skippedRows()).toBe(0);

      await deliverObserved(receiverB, ["1"]);
      expect(skippedRows()).toBe(1);

      observe(receiverA, ["2"]);
      await deliverObserved(receiverA, ["1", "2"]);
      expect(sender.sent).toEqual([
        "c:https://x.com/example/status/1",
        "c:https://x.com/example/status/2",
      ]);
      expect(skippedRows()).toBe(1);
    } finally {
      context.db.close();
    }
  });

  test("送信の応答を待つ間も次の監視対象を取得する", async () => {
    jest.useFakeTimers({ now: Date.parse("2026-09-06T00:00:00Z") });
    const context = createTestContext();
    try {
      const receiverId = addReceiver(context);
      const target = addTarget(context, { userId: "42", handle: "example" });
      context.routes.add({ targetId: target, guildId: "g", channelId: "c1" });
      context.routes.add({ targetId: target, guildId: "g", channelId: "c2" });
      setRouteCreatedAt(context, target, "2026-09-04T00:00:00.000Z");
      const sender = createRecordingSender();
      addTarget(context, { userId: "43", handle: "other" });
      const gate = Promise.withResolvers<void>();
      const controller = new AbortController();
      const fetched: string[] = [];
      const client = {
        async fetchUserTweetsAndReplies(input: {
          userId: string;
          handle: string;
        }): Promise<InternalTimelineFetchResult> {
          fetched.push(input.handle);
          if (fetched.length === 2) controller.abort();
          return timelineResult({
            variables: { userId: input.userId },
            regularPostIds: ["500"],
            unpinnedPostIds: ["500"],
            rateLimitRemaining: 49,
            posts: [timelinePost({ postId: "500", types: ["reply"], referencedPostIds: ["1"] })],
          });
        },
      };
      const collector = new InternalPollCollector({
        receiverId,
        receiverLabel: "receiver-a",
        client,
        targets: context.targets,
        observations: context.observations,
        backlog: context.backlog,
        delivery: new DeliveryService(context.routes, context.deliveries, {
          async sendPostUrl(channel, url, key) {
            const sent = await sender.sendPostUrl(channel, url, key);
            await gate.promise;
            return sent;
          },
        }),
        selectTargets: (targets) => targets,
      });

      clearRecentLogs();
      const running = collector.run(controller.signal);
      await advanceTimers(10_000);
      controller.abort();
      await running;

      expect(fetched).toEqual(["example", "other"]);
      const log = getRecentLogs().find((line) => line.includes("Internal poll found new posts"));
      expect(log).toMatch(/"deliveryQueued":2\b/);
      expect(context.deliveries.queueCounts().sending).toBe(1);
      gate.resolve();
      await flushPromises();
      expect(sender.sent).toEqual([
        "c1:https://x.com/example/status/500",
        "c2:https://x.com/example/status/500",
      ]);
      expect(collector.snapshot()).toMatchObject({
        targets: ["example", "other"],
        rateLimitRemaining: 49,
        lastError: null,
      });
      expect(context.observations.listRecent(10)).toHaveLength(2);
    } finally {
      jest.useRealTimers();
      context.db.close();
    }
  });

  test("応答に混ざる他人の投稿は送らない", async () => {
    const context = createTestContext();
    try {
      const target = addTarget(context, { userId: "42", handle: "example" });
      context.routes.add({ targetId: target, guildId: "g", channelId: "c1" });
      setRouteCreatedAt(context, target, "2026-09-04T00:00:00.000Z");
      const sender = createRecordingSender();
      const controller = new AbortController();
      const collector = createCollector(context, {
        delivery: new DeliveryService(context.routes, context.deliveries, sender),
        fetch: () => {
          controller.abort();
          return timelineResult({
            posts: [
              timelinePost({ postId: "600", authorUserId: "7", authorHandle: "someone" }),
              timelinePost({ postId: "601" }),
            ],
          });
        },
      });

      await collector.run(controller.signal);

      expect(sender.sent).toEqual(["c1:https://x.com/example/status/601"]);
    } finally {
      context.db.close();
    }
  });

  test("監視対象本人の投稿から表示名を取り直し、改名後のリポスト通知を監視対象に結ぶ", async () => {
    const context = createTestContext();
    try {
      const receiverId = addReceiver(context);
      const target = addTarget(context, { userId: "42", handle: "example", displayName: "旧名" });
      const controller = new AbortController();
      const client = {
        async fetchUserTweetsAndReplies(input: {
          userId: string;
        }): Promise<InternalTimelineFetchResult> {
          controller.abort();
          return timelineResult({
            bottomCursor: "cursor",
            variables: { userId: input.userId },
            regularPostIds: ["600", "601"],
            unpinnedPostIds: ["600", "601"],
            // 会話の文脈として先に並ぶ他人の投稿の表示名は使わない。
            posts: [
              timelinePost({
                postId: "600",
                authorUserId: "7",
                authorHandle: "someone",
                authorDisplayName: "他人",
              }),
              timelinePost({ postId: "601", authorUserId: "42", authorDisplayName: "新名" }),
            ],
          });
        },
      };
      const collector = new InternalPollCollector({
        receiverId,
        receiverLabel: "receiver-a",
        client,
        targets: context.targets,
        observations: context.observations,
        backlog: context.backlog,
        delivery: null,
        selectTargets: (targets) => targets,
      });

      await collector.run(controller.signal);

      expect(context.targets.getById(target)?.displayName).toBe("新名");
    } finally {
      context.db.close();
    }
  });

  test("同一起動の2collectorは対象の補完初期化を一度だけ共有する", async () => {
    const context = createTestContext();
    try {
      const receiverA = addReceiver(context, "a");
      const receiverB = addReceiver(context, "b");
      const targetId = addTarget(context, { userId: "42", handle: "example" });
      context.routes.add({ targetId, guildId: "g", channelId: "c" });
      context.backlog.ensure(targetId);
      context.backlog.startFromLatest(targetId, null, "2026-09-05T00:00:00.000Z");
      const originalEnsure = context.backlog.ensure.bind(context.backlog);
      let ensureCalls = 0;
      context.backlog.ensure = (id, now) => {
        ensureCalls += 1;
        return originalEnsure(id, now);
      };
      const runOnce = async (
        backlog: BacklogRepository,
        receiverId: number,
        label: string,
        bottomCursor: string,
      ) => {
        const controller = new AbortController();
        const client = {
          async fetchUserTweetsAndReplies(): Promise<InternalTimelineFetchResult> {
            controller.abort();
            return timelineResult({ bottomCursor });
          },
        };
        const collector = new InternalPollCollector({
          receiverId,
          receiverLabel: label,
          client,
          targets: context.targets,
          observations: context.observations,
          backlog,
          delivery: null,
          selectTargets: (targets) => targets,
        });
        await collector.run(controller.signal);
      };

      await runOnce(context.backlog, receiverA, "a", "cursor-a");
      await runOnce(context.backlog, receiverB, "b", "cursor-b");

      expect(ensureCalls).toBe(1);
      expect(context.backlog.get(targetId)).toMatchObject({
        state: "pending",
        nextCursor: "cursor-a",
      });
      context.backlog.acquire(
        targetId,
        receiverA,
        "2026-09-05T00:00:01.000Z",
        "2026-09-05T00:01:01.000Z",
      );
      context.backlog.savePage({
        targetId,
        receiverId: receiverA,
        requestedCursor: "cursor-a",
        bottomCursor: null,
        regularPostIds: [],
        unpinnedPostTimesMs: [],
        hasUnknownEntries: false,
        now: "2026-09-05T00:00:02.000Z",
      });

      const restartedBacklog = new BacklogRepository(context.db);
      await runOnce(restartedBacklog, receiverA, "a-restarted", "cursor-after-restart");

      expect(restartedBacklog.get(targetId)).toMatchObject({
        state: "pending",
        nextCursor: "cursor-after-restart",
      });
    } finally {
      context.db.close();
    }
  });

  test("担当外の監視対象は取得せず、取得ごとに HTTP ステータスを報告する", async () => {
    const context = createTestContext();
    try {
      const receiverId = addReceiver(context);
      const mine = addTarget(context, { userId: "42", handle: "mine" });
      const theirs = addTarget(context, { userId: "43", handle: "theirs" });
      context.routes.add({ targetId: mine, guildId: "g", channelId: "c1" });
      context.routes.add({ targetId: theirs, guildId: "g", channelId: "c1" });
      const controller = new AbortController();
      const fetched: string[] = [];
      const statuses: Array<number | null> = [];
      const client = {
        async fetchUserTweetsAndReplies(input: {
          userId: string;
          handle: string;
        }): Promise<InternalTimelineFetchResult> {
          fetched.push(input.handle);
          return timelineResult({
            variables: { userId: input.userId },
            responseStatus: 401,
            responseText: null,
            rateLimitLimit: null,
            rateLimitRemaining: null,
          });
        },
      };
      const collector = new InternalPollCollector({
        receiverId,
        receiverLabel: "receiver-a",
        client,
        targets: context.targets,
        observations: context.observations,
        backlog: context.backlog,
        delivery: null,
        selectTargets: (targets) => targets.filter((target) => target.id === mine),
        onPollResponse: (responseStatus) => {
          statuses.push(responseStatus);
          controller.abort();
        },
      });

      await collector.run(controller.signal);

      expect(fetched).toEqual(["mine"]);
      expect(collector.snapshot().targets).toEqual(["mine"]);
      expect(statuses).toEqual([401]);
    } finally {
      context.db.close();
    }
  });

  test("停止後に返ってきた応答は報告しない", async () => {
    const context = createTestContext();
    try {
      const receiverId = addReceiver(context);
      addTarget(context, { userId: "42", handle: "example" });
      const controller = new AbortController();
      const statuses: Array<number | null> = [];
      const client = {
        async fetchUserTweetsAndReplies(input: {
          userId: string;
          handle: string;
        }): Promise<InternalTimelineFetchResult> {
          // 取得中に停止が指示された状況。古い認証情報の結果を次のループへ持ち越さない。
          controller.abort();
          return timelineResult({
            variables: { userId: input.userId },
            responseStatus: 401,
            responseText: null,
            rateLimitLimit: null,
            rateLimitRemaining: null,
          });
        },
      };
      const collector = new InternalPollCollector({
        receiverId,
        receiverLabel: "receiver-a",
        client,
        targets: context.targets,
        observations: context.observations,
        backlog: context.backlog,
        delivery: null,
        selectTargets: (targets) => targets,
        onPollResponse: (responseStatus) => statuses.push(responseStatus),
      });

      await collector.run(controller.signal);

      expect(statuses).toEqual([]);
    } finally {
      context.db.close();
    }
  });
});

describe("定期の取得の間隔", () => {
  const NOW = new Date("2026-09-05T00:00:00.000Z");

  afterEach(() => {
    jest.useRealTimers();
    setSystemTime();
  });

  test("取得が例外で終わっても、失敗の間隔を空けて取得を続ける", async () => {
    const context = createTestContext();
    const controller = new AbortController();
    jest.useFakeTimers({ now: NOW });
    try {
      addTarget(context, { userId: "42", handle: "example" });
      const elapsedMs: number[] = [];
      const collector = createCollector(context, {
        scheduler: createScheduler(),
        fetch: () => {
          elapsedMs.push(Date.now() - NOW.getTime());
          if (elapsedMs.length === 1) throw new Error("disk full");
          controller.abort();
          return timelineResult();
        },
      });

      const running = collector.run(controller.signal);
      await advanceTimers(60_000);
      controller.abort();
      await running;

      expect(elapsedMs).toEqual([0, 30_000]);
    } finally {
      context.db.close();
    }
  });

  test("取得中に担当から外れた対象は、予定からも外す", async () => {
    const context = createTestContext();
    const controller = new AbortController();
    jest.useFakeTimers({ now: NOW });
    try {
      const removed = addTarget(context, { userId: "42", handle: "removed" });
      addTarget(context, { userId: "43", handle: "kept" });
      const scheduler = createScheduler();
      const polled: Array<{ userId: string; scheduled: string[] }> = [];
      const collector = createCollector(context, {
        scheduler,
        fetch: (userId) => {
          polled.push({ userId, scheduled: scheduler.snapshot().map(({ target }) => target) });
          if (polled.length === 1) context.targets.setEnabled(removed, false);
          // 予定に残ると、外れた対象の時刻が来たところで待たずに回り続け、テストが終わらない。
          else controller.abort();
          return timelineResult();
        },
      });

      const running = collector.run(controller.signal);
      await advanceTimers(10_000);
      controller.abort();
      await running;

      expect(polled).toEqual([
        { userId: "42", scheduled: ["42", "43"] },
        { userId: "43", scheduled: ["43"] },
      ]);
    } finally {
      context.db.close();
    }
  });

  test("応答の結果に応じて、次の取得までの間隔を決める", async () => {
    setSystemTime(NOW);
    expect({
      newPost: await waitAfterPoll({ posts: [timelinePost()] }),
      noPost: await waitAfterPoll({}),
      httpError: await waitAfterPoll({ responseStatus: 500, error: "HTTP 500" }),
      unreadable: await waitAfterPoll({ parseError: "unreadable" }),
      rateLimitedWithoutReset: await waitAfterPoll({ responseStatus: 429, error: "HTTP 429" }),
      nearlyExhausted: await waitAfterPoll({
        rateLimitRemaining: 10,
        rateLimitResetAt: "2026-09-05T00:10:00.000Z",
      }),
    }).toEqual({
      newPost: 60_000,
      noPost: 90_000,
      httpError: 30_000,
      unreadable: 30_000,
      rateLimitedWithoutReset: 15 * 60_000,
      nearlyExhausted: 10 * 60_000,
    });
  });
});

function createScheduler(): AdaptivePollScheduler {
  return new AdaptivePollScheduler([], Date.now(), { intervalJitterRatio: 0, resetJitterMs: 0 });
}

/** 1 回だけ取得させ、次の取得までの待ち時間を返す。時刻を止めてから呼ぶ。 */
async function waitAfterPoll(fields: Partial<InternalTimelineFetchResult>): Promise<number> {
  const context = createTestContext();
  try {
    addTarget(context, { userId: "42", handle: "example" });
    const controller = new AbortController();
    const scheduler = createScheduler();
    const collector = createCollector(context, {
      scheduler,
      fetch: () => {
        controller.abort();
        return timelineResult(fields);
      },
    });
    await collector.run(controller.signal);
    return scheduler.next()!.waitMs;
  } finally {
    context.db.close();
  }
}

function createCollector(
  context: TestContext,
  options: {
    fetch: (userId: string) => InternalTimelineFetchResult;
    delivery?: DeliveryService;
    scheduler?: AdaptivePollScheduler;
  },
): InternalPollCollector {
  return new InternalPollCollector({
    receiverId: addReceiver(context),
    receiverLabel: "receiver-a",
    client: { fetchUserTweetsAndReplies: async (target) => options.fetch(target.userId) },
    targets: context.targets,
    observations: context.observations,
    backlog: context.backlog,
    delivery: options.delivery ?? null,
    selectTargets: (targets) => targets,
    ...(options.scheduler === undefined ? {} : { scheduler: options.scheduler }),
  });
}

function createPost(
  id: number,
  postId: string,
  createdAt: string,
  types: string[] = ["original"],
  referencedPostIds: string[] = [],
  referencedAuthorHandle: string | null = null,
  mediaTypes: string[] | null = [],
): StoredTargetPost {
  return {
    id,
    postId,
    createdAt,
    typesJson: JSON.stringify(types),
    referencedPostIdsJson: JSON.stringify(referencedPostIds),
    referencedAuthorHandle,
    mediaTypesJson: mediaTypes === null ? null : JSON.stringify(mediaTypes),
    isNew: true,
  };
}
