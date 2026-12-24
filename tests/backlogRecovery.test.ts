import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { BACKLOG_PAGE_LIMIT } from "../src/db/repositories/backlog";
import { applyMigrations } from "../src/db/schema";
import { applyRetentionInChunks } from "../src/maintenance/retention";
import { InternalPollCollector } from "../src/pipeline/internalPollCollector";
import { DeliveryService } from "../src/services/deliveryService";
import { AdaptivePollScheduler } from "../src/x/adaptivePollScheduler";
import type { InternalTimelineFetchResult } from "../src/x/internalGraphql";
import {
  addReceiver,
  addTarget,
  createRecordingSender,
  createTestContext,
  enqueueDelivery,
  postIdAt,
  setRouteCreatedAt,
} from "./helpers/database";
import { timelinePost, timelineResult } from "./helpers/timeline";

describe("停止中投稿の補完", () => {
  test("収集ループは履歴の末尾の形とnotBeforeより古いページを補完の完了として保存する", async () => {
    const cases = [
      {
        cursorPage: page([], "end-2", [], 498),
        reason: "timeline_exhausted",
      },
      {
        cursorPage: page([postAt("old", "2026-08-01T00:00:00.000Z")], "cursor-2", ["old"], 498),
        reason: "not_before_reached",
      },
    ];
    for (const { cursorPage, reason } of cases) {
      const context = createTestContext();
      try {
        const receiverId = addReceiver(context);
        const targetId = addTarget(context, { userId: "42", handle: "example" });
        context.routes.add({ targetId, guildId: "g", channelId: "c" });
        setRouteCreatedAt(context, targetId, "2026-09-01T00:00:00.000Z");
        const controller = new AbortController();
        const requests: Array<string | null> = [];
        const client = {
          async fetchUserTweetsAndReplies(
            _target: { userId: string; handle: string },
            cursor?: string,
          ): Promise<InternalTimelineFetchResult> {
            requests.push(cursor ?? null);
            if (cursor === undefined) return page([post("3")], "end-1", ["3"], 499);
            controller.abort();
            return cursorPage;
          },
        };
        const collector = new InternalPollCollector({
          receiverId,
          receiverLabel: "receiver-a",
          client,
          targets: context.targets,
          observations: context.observations,
          backlog: context.backlog,
          delivery: new DeliveryService(
            context.routes,
            context.deliveries,
            createRecordingSender(),
          ),
          selectTargets: (targets) => targets,
          scheduler: fastScheduler(),
        });

        await collector.run(controller.signal);

        expect(requests).toEqual([null, "end-1"]);
        expect(context.backlog.get(targetId)).toMatchObject({
          state: "complete",
          nextCursor: null,
          lastStopReason: reason,
        });
      } finally {
        context.db.close();
      }
    }
  });

  test("通常取得と複数の補完ページを交互に取得し、ページ間重複を一度だけ送る", async () => {
    const context = createTestContext();
    try {
      const receiverId = addReceiver(context);
      const targetId = addTarget(context, { userId: "42", handle: "example" });
      context.routes.add({ targetId, guildId: "g", channelId: "c" });
      setRouteCreatedAt(context, targetId, "2026-09-01T00:00:00.000Z");
      const controller = new AbortController();
      const requests: Array<string | null> = [];
      const pages = new Map<string, InternalTimelineFetchResult>([
        ["latest", page([post("3"), post("2")], "cursor-1", ["3", "2"], 499)],
        ["cursor-1", page([post("2"), post("1")], "cursor-2", ["2", "1"], 498)],
        ["cursor-2", page([post("1"), post("0")], null, ["1", "0"], 497)],
      ]);
      const client = {
        async fetchUserTweetsAndReplies(
          _target: { userId: string; handle: string },
          cursor?: string,
        ): Promise<InternalTimelineFetchResult> {
          requests.push(cursor ?? null);
          return pages.get(cursor ?? "latest")!;
        },
      };
      const sender = createRecordingSender();
      const delivery = new DeliveryService(context.routes, context.deliveries, {
        async sendPostUrl(channelId, postUrl, sendKey) {
          const sent = await sender.sendPostUrl(channelId, postUrl, sendKey);
          if (postUrl.endsWith("/0")) controller.abort();
          return sent;
        },
      });
      const statuses: Array<number | null> = [];
      const collector = new InternalPollCollector({
        receiverId,
        receiverLabel: "receiver-a",
        client,
        targets: context.targets,
        observations: context.observations,
        backlog: context.backlog,
        delivery,
        selectTargets: (targets) => targets,
        onPollResponse: (status) => statuses.push(status),
        scheduler: fastScheduler(),
      });

      await collector.run(controller.signal);

      expect(requests).toEqual([null, "cursor-1", null, "cursor-2"]);
      expect(sender.sent.map((value) => value.split("/").at(-1))).toEqual(["3", "2", "1", "0"]);
      expect(statuses).toEqual([200, 200, 200, 200]);
      expect(context.backlog.get(targetId)).toMatchObject({
        state: "complete",
        pagesFetched: 2,
        lastStopReason: "bottom_cursor_missing",
      });
      expect(context.deliveries.queueCounts()).toEqual({ pending: 0, sending: 0, failed: 0 });
    } finally {
      context.db.close();
    }
  });

  test("補完が終わった後の通常取得では、補完を始め直さない", async () => {
    const context = createTestContext();
    try {
      const receiverId = addReceiver(context);
      const targetId = addTarget(context, { userId: "42", handle: "example" });
      context.routes.add({ targetId, guildId: "g", channelId: "c" });
      const controller = new AbortController();
      const requests: Array<string | null> = [];
      const collector = new InternalPollCollector({
        receiverId,
        receiverLabel: "receiver-a",
        client: {
          async fetchUserTweetsAndReplies(_target, cursor) {
            requests.push(cursor ?? null);
            if (requests.length === 4) controller.abort();
            return page([], cursor === undefined ? "cursor-1" : null, [], 499);
          },
        },
        targets: context.targets,
        observations: context.observations,
        backlog: context.backlog,
        delivery: null,
        selectTargets: (targets) => targets,
        scheduler: fastScheduler(),
      });

      await collector.run(controller.signal);

      expect(requests).toEqual([null, "cursor-1", null, null]);
      expect(context.backlog.get(targetId)).toMatchObject({ state: "complete", pagesFetched: 1 });
    } finally {
      context.db.close();
    }
  });

  test("保存したカーソルから再開し、固定投稿を除く通常エントリの重なりで完了する", () => {
    const context = createTestContext();
    try {
      const receiverA = addReceiver(context, "a");
      const receiverB = addReceiver(context, "b");
      const targetId = addTarget(context, { handle: "example" });
      context.routes.add({ targetId, guildId: "g", channelId: "c" });
      setRouteCreatedAt(context, targetId, "2026-09-01T00:00:00.000Z");
      seedSuccessfulObservation(context.db, receiverA, targetId, ["known-1", "known-2", "known-3"]);
      expect(context.backlog.ensure(targetId)).toMatchObject({
        notBefore: "2026-09-02T00:00:00.000Z",
        knownPostIds: ["known-1", "known-2", "known-3"],
      });
      context.backlog.startFromLatest(targetId, "cursor-1", "2026-09-03T00:00:00.000Z");
      const acquired = context.backlog.acquire(
        targetId,
        receiverA,
        "2026-09-03T00:00:01.000Z",
        "2026-09-03T00:01:01.000Z",
      );
      expect(acquired?.nextCursor).toBe("cursor-1");
      expect(
        context.backlog.acquire(
          targetId,
          receiverB,
          "2026-09-03T00:00:02.000Z",
          "2026-09-03T00:01:02.000Z",
        ),
      ).toBeNull();
      context.backlog.stop(targetId, receiverA, "HTTP 429", "2026-09-03T00:00:03.000Z");

      const resumed = context.backlog.acquire(
        targetId,
        receiverB,
        "2026-09-03T00:00:04.000Z",
        "2026-09-03T00:01:04.000Z",
      );
      expect(resumed?.nextCursor).toBe("cursor-1");
      const savePage = (
        requestedCursor: string,
        bottomCursor: string,
        regularPostIds: string[],
      ): void =>
        context.backlog.savePage({
          targetId,
          receiverId: receiverB,
          requestedCursor,
          bottomCursor,
          regularPostIds,
          unpinnedPostTimesMs: [null],
          hasUnknownEntries: false,
          now: "2026-09-03T00:00:05.000Z",
        });
      savePage("cursor-1", "cursor-2", ["new", "known-1", "known-2"]);
      expect(context.backlog.get(targetId)?.state).toBe("pending");
      savePage("cursor-2", "cursor-3", ["known-1", "known-2", "known-3"]);
      expect(context.backlog.get(targetId)).toMatchObject({
        state: "complete",
        lastStopReason: "known_posts_overlap",
      });
    } finally {
      context.db.close();
    }
  });

  test("完了後の次回起動で直前の通常取得を境界に再開し、新しい投稿先の登録時刻を守る", async () => {
    const context = createTestContext();
    try {
      const receiverId = addReceiver(context);
      const targetId = addTarget(context, { userId: "42", handle: "example" });
      context.routes.add({ targetId, guildId: "g", channelId: "old-channel" });
      setRouteCreatedAt(context, targetId, "2026-09-01T00:00:00.000Z");
      seedSuccessfulObservation(context.db, receiverId, targetId, [
        "known-1",
        "known-2",
        "known-3",
      ]);
      context.backlog.ensure(targetId, "2026-09-03T00:00:00.000Z");
      context.backlog.startFromLatest(targetId, "first-cursor", "2026-09-03T00:00:01.000Z");
      context.backlog.acquire(
        targetId,
        receiverId,
        "2026-09-03T00:00:02.000Z",
        "2026-09-03T00:01:02.000Z",
      );
      context.backlog.savePage({
        targetId,
        receiverId,
        requestedCursor: "first-cursor",
        bottomCursor: "older-cursor",
        regularPostIds: ["known-1", "known-2", "known-3"],
        unpinnedPostTimesMs: [null],
        hasUnknownEntries: false,
        now: "2026-09-03T00:00:03.000Z",
      });
      seedSuccessfulObservation(
        context.db,
        receiverId,
        targetId,
        ["boundary-1", "boundary-2", "boundary-3"],
        "2026-09-03T12:00:00.000Z",
      );
      seedSuccessfulObservation(
        context.db,
        receiverId,
        targetId,
        ["older-1", "older-2", "older-3"],
        "2026-09-03T13:00:00.000Z",
        "older-cursor",
      );
      const newRoute = context.routes.add({
        targetId,
        guildId: "g",
        channelId: "new-channel",
      }).route;
      setRouteCreatedAtById(context.db, newRoute.id, "2026-09-04T00:00:00.000Z");

      const controller = new AbortController();
      const requests: Array<string | null> = [];
      const client = {
        async fetchUserTweetsAndReplies(
          _target: { userId: string; handle: string },
          cursor?: string,
        ): Promise<InternalTimelineFetchResult> {
          requests.push(cursor ?? null);
          if (cursor === undefined) {
            return page(
              [
                postAt("offline-before-route", "2026-09-03T11:00:00.000Z"),
                postAt("offline-after-route", "2026-09-04T12:00:00.000Z"),
              ],
              "second-cursor",
              ["offline-before-route", "offline-after-route"],
              499,
            );
          }
          controller.abort();
          return page(
            [
              postAt("boundary-1", "2026-09-03T11:59:57.000Z"),
              postAt("boundary-2", "2026-09-03T11:59:58.000Z"),
              postAt("boundary-3", "2026-09-03T11:59:59.000Z"),
            ],
            "unused-cursor",
            ["boundary-1", "boundary-2", "boundary-3"],
            498,
          );
        },
      };
      const sender = createRecordingSender();
      const originalAcquire = context.backlog.acquire.bind(context.backlog);
      const leaseDurationsMs: number[] = [];
      context.backlog.acquire = (id, receiver, now, leaseUntil) => {
        leaseDurationsMs.push(new Date(leaseUntil).getTime() - new Date(now).getTime());
        return originalAcquire(id, receiver, now, leaseUntil);
      };
      const collector = new InternalPollCollector({
        receiverId,
        receiverLabel: "receiver-a",
        client,
        targets: context.targets,
        observations: context.observations,
        backlog: context.backlog,
        delivery: new DeliveryService(context.routes, context.deliveries, sender),
        selectTargets: (targets) => targets,
        scheduler: fastScheduler(),
      });

      await collector.run(controller.signal);

      expect(requests).toEqual([null, "second-cursor"]);
      expect(leaseDurationsMs).toEqual([60_000]);
      expect(context.backlog.get(targetId)).toMatchObject({
        state: "complete",
        notBefore: "2026-09-03T12:00:00.000Z",
        knownPostIds: ["boundary-1", "boundary-2", "boundary-3"],
        pagesFetched: 1,
        seenCursors: ["second-cursor"],
        lastStopReason: "known_posts_overlap",
      });
      expect(sender.sent.filter((value) => value.startsWith("new-channel:"))).toEqual([
        "new-channel:https://x.com/example/status/offline-after-route",
      ]);
      expect(sender.sent.filter((value) => value.startsWith("old-channel:"))).toEqual([
        "old-channel:https://x.com/example/status/offline-before-route",
        "old-channel:https://x.com/example/status/offline-after-route",
      ]);
    } finally {
      context.db.close();
    }
  });

  test("補完の途中で止まり、最新のページが前回の取得まで届かなければ、最新のページから補完し直す", async () => {
    const context = createTestContext();
    try {
      const receiverId = addReceiver(context);
      const targetId = addTarget(context, { userId: "42", handle: "example" });
      context.routes.add({ targetId, guildId: "g", channelId: "c" });
      setRouteCreatedAt(context, targetId, "2026-09-01T00:00:00.000Z");
      context.backlog.ensure(targetId, "2026-09-02T00:00:00.000Z");
      context.backlog.startFromLatest(targetId, "first", "2026-09-02T00:00:00.000Z");
      context.backlog.savePage({
        targetId,
        receiverId,
        requestedCursor: "first",
        bottomCursor: "before-stop",
        regularPostIds: [],
        unpinnedPostTimesMs: [null],
        hasUnknownEntries: false,
        now: "2026-09-02T00:00:00.000Z",
      });
      seedSuccessfulObservation(context.db, receiverId, targetId, [], "2026-09-02T00:00:00.000Z");
      const offline = [
        "2026-09-02T04:00:00.000Z",
        "2026-09-02T03:00:00.000Z",
        "2026-09-02T02:00:00.000Z",
      ].map((createdAt) => postAt(postIdAt(createdAt), createdAt));
      const unfinished = postAt(postIdAt("2026-09-01T12:00:00.000Z"), "2026-09-01T12:00:00.000Z");
      const oldPostOfOther = { ...unfinished, authorUserId: "99" };
      const pages = new Map<string | null, InternalTimelineFetchResult>([
        [
          null,
          page(
            [offline[0]!, oldPostOfOther],
            "gap",
            [offline[0]!.postId, oldPostOfOther.postId],
            499,
          ),
        ],
        [
          "gap",
          page(
            offline.slice(1),
            "rest",
            offline.slice(1).map((value) => value.postId),
            498,
          ),
        ],
        ["rest", page([unfinished], null, [unfinished.postId], 497)],
      ]);
      const controller = new AbortController();
      const requests: Array<string | null> = [];
      const sender = createRecordingSender();
      const collector = new InternalPollCollector({
        receiverId,
        receiverLabel: "receiver-a",
        client: {
          async fetchUserTweetsAndReplies(_target, cursor) {
            requests.push(cursor ?? null);
            if (cursor === "rest" || requests.length > 10) controller.abort();
            return pages.get(cursor ?? null) ?? page([], null, [], 496);
          },
        },
        targets: context.targets,
        observations: context.observations,
        backlog: context.backlog,
        delivery: new DeliveryService(context.routes, context.deliveries, sender),
        selectTargets: (targets) => targets,
        scheduler: fastScheduler(),
      });

      await collector.run(controller.signal);

      expect(requests).toEqual([null, "gap", null, "rest"]);
      expect(sender.sent).toEqual(
        [...offline, unfinished].map((value) => `c:https://x.com/example/status/${value.postId}`),
      );
      expect(context.backlog.get(targetId)).toMatchObject({
        state: "complete",
        pagesFetched: 2,
        seenCursors: ["gap", "rest"],
      });
    } finally {
      context.db.close();
    }
  });

  test("補完し直すべきページに次のカーソルが無ければ、次の通常取得で決め直す", () => {
    const context = createTestContext();
    try {
      const targetId = addTarget(context);
      context.routes.add({ targetId, guildId: "g", channelId: "c" });
      context.backlog.ensure(targetId, "2026-09-02T00:00:00.000Z");
      context.backlog.startFromLatest(targetId, "before-stop", "2026-09-02T00:00:00.000Z");
      const latest = (bottomCursor: string | null): void => {
        expect(context.backlog.prepareForStartup(targetId)).toBe(true);
        context.backlog.startFromLatestOnce(
          targetId,
          { bottomCursor, ownRegularPostIds: [] },
          "2026-09-03T00:00:00.000Z",
        );
      };

      latest(null);
      expect(context.backlog.get(targetId)?.nextCursor).toBe("before-stop");
      latest("latest");
      expect(context.backlog.get(targetId)?.nextCursor).toBe("latest");
      expect(context.backlog.prepareForStartup(targetId)).toBe(false);
    } finally {
      context.db.close();
    }
  });

  test("期限内の競合を拒否し、1分のリース期限から別受信へ引き継ぐ", () => {
    const context = createTestContext();
    try {
      const receiverA = addReceiver(context, "a");
      const receiverB = addReceiver(context, "b");
      const targetId = addTarget(context, { handle: "example" });
      context.routes.add({ targetId, guildId: "g", channelId: "c" });
      context.backlog.ensure(targetId);
      context.backlog.startFromLatest(targetId, "cursor-1", "2026-09-03T00:00:00.000Z");

      expect(
        context.backlog.acquire(
          targetId,
          receiverA,
          "2026-09-03T00:00:01.000Z",
          "2026-09-03T00:01:01.000Z",
        ),
      ).not.toBeNull();
      expect(
        context.backlog.acquire(
          targetId,
          receiverB,
          "2026-09-03T00:01:00.999Z",
          "2026-09-03T00:02:00.999Z",
        ),
      ).toBeNull();
      expect(
        context.backlog.acquire(
          targetId,
          receiverB,
          "2026-09-03T00:01:01.000Z",
          "2026-09-03T00:02:01.000Z",
        ),
      ).toMatchObject({ leaseReceiverId: receiverB });
      context.backlog.stop(targetId, receiverA, "HTTP 500", "2026-09-03T00:01:01.000Z");
      expect(context.backlog.get(targetId)?.leaseReceiverId).toBe(receiverB);
      context.backlog.savePage({
        targetId,
        receiverId: receiverA,
        requestedCursor: "cursor-1",
        bottomCursor: "cursor-2",
        regularPostIds: [],
        unpinnedPostTimesMs: [null],
        hasUnknownEntries: false,
        now: "2026-09-03T00:01:01.001Z",
      });
      context.backlog.savePage({
        targetId,
        receiverId: receiverB,
        requestedCursor: "cursor-1",
        bottomCursor: "stale-cursor",
        regularPostIds: [],
        unpinnedPostTimesMs: [null],
        hasUnknownEntries: false,
        now: "2026-09-03T00:01:01.002Z",
      });
      expect(context.backlog.get(targetId)).toMatchObject({
        nextCursor: "cursor-2",
        pagesFetched: 1,
        leaseReceiverId: null,
      });
    } finally {
      context.db.close();
    }
  });

  test("60秒を超えるDiscord送信中に別受信が次ページのリースを取得できる", async () => {
    const context = createTestContext();
    try {
      const receiverA = addReceiver(context, "a");
      const receiverB = addReceiver(context, "b");
      const targetId = addTarget(context, { userId: "42", handle: "example" });
      context.routes.add({ targetId, guildId: "g", channelId: "c" });
      setRouteCreatedAt(context, targetId, "2026-09-01T00:00:00.000Z");
      context.backlog.ensure(targetId);
      context.backlog.startFromLatest(targetId, "cursor-1", "2026-09-03T00:00:00.000Z");
      seedSuccessfulObservation(context.db, receiverA, targetId, [], "2026-09-03T00:00:00.000Z");
      const alreadyFetched = postAt(
        postIdAt("2026-08-31T00:00:00.000Z"),
        "2026-08-31T00:00:00.000Z",
      );
      const controller = new AbortController();
      const requests: Array<string | null> = [];
      const client = {
        async fetchUserTweetsAndReplies(
          _target: { userId: string; handle: string },
          cursor?: string,
        ): Promise<InternalTimelineFetchResult> {
          requests.push(cursor ?? null);
          return cursor === undefined
            ? page([alreadyFetched], "unused-latest-cursor", [alreadyFetched.postId], 499)
            : page([post("1"), post("2")], "cursor-2", ["1", "2"], 498);
        },
      };
      const originalAcquire = context.backlog.acquire.bind(context.backlog);
      let firstLeaseUntil: string | null = null;
      context.backlog.acquire = (id, receiverId, now, leaseUntil) => {
        const acquired = originalAcquire(id, receiverId, now, leaseUntil);
        if (receiverId === receiverA && acquired !== null) firstLeaseUntil = leaseUntil;
        return acquired;
      };
      let sendCalls = 0;
      const delivery = new DeliveryService(context.routes, context.deliveries, {
        async sendPostUrl() {
          sendCalls += 1;
          if (sendCalls > 1) return { messageId: "accepted", embedLinks: null };
          expect(context.deliveries.queueCounts()).toEqual({ pending: 1, sending: 1, failed: 0 });
          expect(context.backlog.get(targetId)).toMatchObject({
            nextCursor: "cursor-2",
            pagesFetched: 1,
            leaseReceiverId: null,
          });
          const takeoverAt = new Date(new Date(firstLeaseUntil!).getTime() + 1).toISOString();
          const nextLeaseUntil = new Date(new Date(takeoverAt).getTime() + 60_000).toISOString();
          expect(originalAcquire(targetId, receiverB, takeoverAt, nextLeaseUntil)).toMatchObject({
            nextCursor: "cursor-2",
            leaseReceiverId: receiverB,
          });
          controller.abort();
          return { messageId: "accepted", embedLinks: null };
        },
      });
      const collector = new InternalPollCollector({
        receiverId: receiverA,
        receiverLabel: "a",
        client,
        targets: context.targets,
        observations: context.observations,
        backlog: context.backlog,
        delivery,
        selectTargets: (targets) => targets,
        scheduler: fastScheduler(),
      });

      await collector.run(controller.signal);

      expect(requests).toEqual([null, "cursor-1"]);
      expect(sendCalls).toBe(2);
      expect(context.backlog.get(targetId)).toMatchObject({
        nextCursor: "cursor-2",
        pagesFetched: 1,
        leaseReceiverId: receiverB,
      });
    } finally {
      context.db.close();
    }
  });

  test("取得したカーソルと同じカーソルが返ったら、循環として完了にする", () => {
    const context = createTestContext();
    try {
      const receiverId = addReceiver(context);
      const targetId = addTarget(context, { handle: "example" });
      context.routes.add({ targetId, guildId: "g", channelId: "c" });
      context.backlog.ensure(targetId);
      context.backlog.startFromLatest(targetId, "cursor-1", "2026-09-03T00:00:00.000Z");
      context.backlog.savePage({
        targetId,
        receiverId,
        requestedCursor: "cursor-1",
        bottomCursor: "cursor-1",
        regularPostIds: [],
        unpinnedPostTimesMs: [null],
        hasUnknownEntries: false,
        now: "2026-09-03T00:00:03.000Z",
      });
      expect(context.backlog.get(targetId)).toMatchObject({
        state: "complete",
        lastStopReason: "cursor_cycle",
      });
    } finally {
      context.db.close();
    }
  });

  test("途中で一度使ったカーソルへ戻ったときも、循環として完了にする", () => {
    const context = createTestContext();
    try {
      const receiverId = addReceiver(context);
      const targetId = addTarget(context, { handle: "example" });
      context.routes.add({ targetId, guildId: "g", channelId: "c" });
      context.backlog.ensure(targetId);
      context.backlog.startFromLatest(targetId, "cursor-1", "2026-09-03T00:00:00.000Z");
      const savePage = (requestedCursor: string, bottomCursor: string): void =>
        context.backlog.savePage({
          targetId,
          receiverId,
          requestedCursor,
          bottomCursor,
          regularPostIds: [],
          unpinnedPostTimesMs: [null],
          hasUnknownEntries: false,
          now: "2026-09-03T00:00:03.000Z",
        });
      savePage("cursor-1", "cursor-2");
      expect(context.backlog.get(targetId)).toMatchObject({
        state: "pending",
        nextCursor: "cursor-2",
        seenCursors: ["cursor-1"],
      });
      savePage("cursor-2", "cursor-1");
      expect(context.backlog.get(targetId)).toMatchObject({
        state: "complete",
        nextCursor: null,
        seenCursors: ["cursor-1", "cursor-2"],
        lastStopReason: "cursor_cycle",
      });
    } finally {
      context.db.close();
    }
  });

  test("通常取得が失敗した間は補完を始めず、補完の取得が失敗したときはカーソルを残して理由を保存する", async () => {
    const context = createTestContext();
    try {
      const receiverId = addReceiver(context);
      const targetId = addTarget(context, { userId: "42", handle: "example" });
      context.routes.add({ targetId, guildId: "g", channelId: "c" });
      setRouteCreatedAt(context, targetId, "2026-09-01T00:00:00.000Z");
      const controller = new AbortController();
      const failed = (fields: Partial<InternalTimelineFetchResult>) => ({
        ...page([], null, [], 499),
        ...fields,
      });
      const responses = [
        failed({ responseStatus: 500, error: "HTTP 500" }),
        failed({ parseError: "latest-unreadable" }),
        page([post("3")], "cursor-1", ["3"], 498),
        failed({ responseStatus: 500, error: "HTTP 500" }),
        page([post("3")], "cursor-1", ["3"], 497),
        failed({ parseError: "backfill-unreadable" }),
      ];
      const requests: Array<string | null> = [];
      const progressBefore: unknown[] = [];
      const client = {
        async fetchUserTweetsAndReplies(
          _target: { userId: string; handle: string },
          cursor?: string,
        ): Promise<InternalTimelineFetchResult> {
          requests.push(cursor ?? null);
          const progress = context.backlog.get(targetId);
          progressBefore.push([progress?.nextCursor, progress?.lastStopReason]);
          const response = responses.shift()!;
          if (responses.length === 0) controller.abort();
          return response;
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
        scheduler: fastScheduler(),
      });

      await collector.run(controller.signal);

      expect(collector.snapshot().lastError).toBe("backfill-unreadable");
      expect(requests).toEqual([null, null, null, "cursor-1", null, "cursor-1"]);
      expect(progressBefore).toEqual([
        [null, null],
        [null, null],
        [null, null],
        ["cursor-1", "page_saved"],
        ["cursor-1", "HTTP 500"],
        ["cursor-1", "HTTP 500"],
      ]);
      expect(context.backlog.get(targetId)).toMatchObject({
        state: "pending",
        nextCursor: "cursor-1",
        lastStopReason: "backfill-unreadable",
        leaseUntil: null,
      });
    } finally {
      context.db.close();
    }
  });

  test("判別できないエントリのあるページでは続け、投稿枠もそれも無いページは毎回別のBottomカーソルが付いても完了にする", () => {
    const context = createTestContext();
    try {
      const receiverId = addReceiver(context);
      const targetId = addTarget(context, { handle: "example" });
      context.routes.add({ targetId, guildId: "g", channelId: "c" });
      setRouteCreatedAt(context, targetId, "2026-09-01T00:00:00.000Z");
      context.backlog.ensure(targetId, "2026-09-02T00:00:00.000Z");
      context.backlog.startFromLatest(targetId, "end-rWY", "2026-09-03T00:00:00.000Z");
      const savePage = (
        requestedCursor: string,
        bottomCursor: string,
        hasUnknownEntries: boolean,
      ): void => {
        context.backlog.acquire(
          targetId,
          receiverId,
          "2026-09-03T00:00:01.000Z",
          "2026-09-03T00:01:01.000Z",
        );
        context.backlog.savePage({
          targetId,
          receiverId,
          requestedCursor,
          bottomCursor,
          regularPostIds: [],
          unpinnedPostTimesMs: [],
          hasUnknownEntries,
          now: "2026-09-03T00:00:02.000Z",
        });
      };

      savePage("end-rWY", "end-rWU", true);
      expect(context.backlog.get(targetId)).toMatchObject({
        state: "pending",
        lastStopReason: "page_saved",
      });

      savePage("end-rWU", "end-rWQ", false);
      expect(context.backlog.get(targetId)).toMatchObject({
        state: "complete",
        nextCursor: null,
        lastStopReason: "timeline_exhausted",
      });
    } finally {
      context.db.close();
    }
  });

  test("投稿枠がすべてnotBeforeより古いページで完了し、境界に届くページと時刻不明の枠や判別できないエントリを含むページでは続ける", () => {
    const context = createTestContext();
    try {
      const receiverId = addReceiver(context);
      const targetId = addTarget(context, { handle: "example" });
      context.routes.add({ targetId, guildId: "g", channelId: "c" });
      setRouteCreatedAt(context, targetId, "2026-09-01T00:00:00.000Z");
      context.backlog.ensure(targetId, "2026-09-02T00:00:00.000Z");
      context.backlog.startFromLatest(targetId, "cursor-1", "2026-09-03T00:00:00.000Z");
      const savePage = (
        requestedCursor: string,
        bottomCursor: string,
        postTimes: Array<string | null>,
        hasUnknownEntries = false,
      ): void => {
        context.backlog.acquire(
          targetId,
          receiverId,
          "2026-09-03T00:00:01.000Z",
          "2026-09-03T00:01:01.000Z",
        );
        context.backlog.savePage({
          targetId,
          receiverId,
          requestedCursor,
          bottomCursor,
          regularPostIds: [],
          unpinnedPostTimesMs: postTimes.map((value) =>
            value === null ? null : Date.parse(value),
          ),
          hasUnknownEntries,
          now: "2026-09-03T00:00:02.000Z",
        });
      };

      savePage("cursor-1", "cursor-2", ["2026-08-31T00:00:00.000Z", "2026-09-01T00:00:00.000Z"]);
      expect(context.backlog.get(targetId)).toMatchObject({
        state: "pending",
        nextCursor: "cursor-2",
        lastStopReason: "page_saved",
      });

      savePage("cursor-2", "cursor-3", ["2026-08-30T00:00:00.000Z", null]);
      expect(context.backlog.get(targetId)).toMatchObject({ state: "pending" });

      savePage("cursor-3", "cursor-4", ["2026-08-30T00:00:00.000Z"], true);
      expect(context.backlog.get(targetId)).toMatchObject({ state: "pending" });

      savePage("cursor-4", "cursor-5", ["2026-08-30T00:00:00.000Z", "2026-08-31T00:00:00.000Z"]);
      expect(context.backlog.get(targetId)).toMatchObject({
        state: "complete",
        nextCursor: null,
        pagesFetched: 4,
        lastStopReason: "not_before_reached",
      });
    } finally {
      context.db.close();
    }
  });

  test("終端を判定できないまま上限のページ数に達したら完了にする", () => {
    const context = createTestContext();
    try {
      const receiverId = addReceiver(context);
      const targetId = addTarget(context, { handle: "example" });
      context.routes.add({ targetId, guildId: "g", channelId: "c" });
      context.backlog.ensure(targetId, "2026-09-02T00:00:00.000Z");
      context.backlog.startFromLatest(targetId, "cursor-0", "2026-09-03T00:00:00.000Z");
      for (let index = 0; index < BACKLOG_PAGE_LIMIT; index += 1) {
        expect(context.backlog.get(targetId)?.state).toBe("pending");
        context.backlog.acquire(
          targetId,
          receiverId,
          "2026-09-03T00:00:01.000Z",
          "2026-09-03T00:01:01.000Z",
        );
        context.backlog.savePage({
          targetId,
          receiverId,
          requestedCursor: `cursor-${index}`,
          bottomCursor: `cursor-${index + 1}`,
          regularPostIds: [],
          unpinnedPostTimesMs: [],
          hasUnknownEntries: true,
          now: "2026-09-03T00:00:02.000Z",
        });
      }
      expect(context.backlog.get(targetId)).toMatchObject({
        state: "complete",
        pagesFetched: BACKLOG_PAGE_LIMIT,
        lastStopReason: "page_limit_reached",
      });
    } finally {
      context.db.close();
    }
  });
});

describe("永続送信キュー", () => {
  test("保存直後の停止と送信中の停止を再起動後に送る", async () => {
    const context = createTestContext();
    try {
      const targetId = addTarget(context, { handle: "example" });
      const route = context.routes.add({ targetId, guildId: "g", channelId: "c" }).route;
      setRouteCreatedAt(context, targetId, "2026-09-01T00:00:00.000Z");
      enqueue(context, targetId, route.id, "1");
      enqueue(context, targetId, route.id, "2");
      context.db.query("UPDATE delivery_queue SET state = 'sending' WHERE post_id = '2'").run();
      const sender = createRecordingSender();

      const restarted = new DeliveryService(context.routes, context.deliveries, sender);
      await restarted.drain();

      expect(sender.sent.map((value) => value.split("/").at(-1))).toEqual(["1", "2"]);
      expect(context.deliveries.queueCounts()).toEqual({ pending: 0, sending: 0, failed: 0 });
    } finally {
      context.db.close();
    }
  });

  test("補完進捗とキューの確定後かつ送信前の停止から背景drainで再開する", async () => {
    const context = createTestContext();
    try {
      const receiverId = addReceiver(context);
      const targetId = addTarget(context, { handle: "example" });
      const route = context.routes.add({ targetId, guildId: "g", channelId: "c" }).route;
      context.backlog.ensure(targetId);
      context.backlog.startFromLatest(targetId, "cursor-1", "2026-09-03T00:00:00.000Z");
      context.backlog.acquire(
        targetId,
        receiverId,
        "2026-09-03T00:00:01.000Z",
        "2026-09-03T00:01:01.000Z",
      );
      context.deliveries.enqueueBatch(
        [
          {
            targetId,
            routeId: route.id,
            postId: "1",
            postUrl: "https://x.com/example/status/1",
            kindsJson: '["posts"]',
            postCreatedAt: "2026-09-03T00:00:02.000Z",
            source: "internal_graphql",
            sourceRecordId: 1,
            queuedAt: "2026-09-03T00:00:03.000Z",
          },
        ],
        () => {
          context.backlog.savePage({
            targetId,
            receiverId,
            requestedCursor: "cursor-1",
            bottomCursor: "cursor-2",
            regularPostIds: ["1"],
            unpinnedPostTimesMs: [null],
            hasUnknownEntries: false,
            now: "2026-09-03T00:00:03.000Z",
          });
        },
      );
      const sender = createRecordingSender();

      expect(sender.sent).toEqual([]);
      expect(context.deliveries.queueCounts()).toEqual({ pending: 1, sending: 0, failed: 0 });
      expect(context.backlog.get(targetId)).toMatchObject({
        nextCursor: "cursor-2",
        pagesFetched: 1,
      });

      const restarted = new DeliveryService(context.routes, context.deliveries, sender);
      await restarted.drain();

      expect(sender.sent).toEqual(["c:https://x.com/example/status/1"]);
      expect(context.deliveries.queueCounts()).toEqual({ pending: 0, sending: 0, failed: 0 });
    } finally {
      context.db.close();
    }
  });

  test("入れた順によらず、投稿時刻の古い行から送る", async () => {
    const context = createTestContext();
    try {
      const targetId = addTarget(context, { handle: "example" });
      const { route } = context.routes.add({ targetId, guildId: "g", channelId: "c" });
      enqueue(context, targetId, route.id, "2", "2026-09-03T02:00:00.000Z");
      enqueue(context, targetId, route.id, "1", "2026-09-03T01:00:00.000Z");
      const sender = createRecordingSender();

      await new DeliveryService(context.routes, context.deliveries, sender).drain();

      expect(sender.sent.map((value) => value.split("/").at(-1))).toEqual(["1", "2"]);
    } finally {
      context.db.close();
    }
  });

  test("送信失敗を永続化して次回に再試行する", async () => {
    const context = createTestContext();
    try {
      const targetId = addTarget(context, { handle: "example" });
      context.routes.add({ targetId, guildId: "g", channelId: "c" });
      setRouteCreatedAt(context, targetId, "2026-09-01T00:00:00.000Z");
      let fail = true;
      const service = new DeliveryService(context.routes, context.deliveries, {
        async sendPostUrl() {
          if (fail) throw new Error("Discord down");
          return { messageId: "accepted", embedLinks: null };
        },
      });
      const deliverable = {
        source: "webpush" as const,
        sourceRecordId: 1,
        targetId,
        postId: "1",
        postUrl: "https://x.com/example/status/1",
        createdAt: "2026-09-02T00:00:00.000Z",
        kinds: ["posts"] as const,
        mediaTypes: [],
      };
      expect(await service.deliver(deliverable)).toMatchObject({ failed: 1 });
      expect(context.deliveries.queueCounts().failed).toBe(1);
      expect(context.deliveries.listQueueByPostIds(["1"])).toMatchObject([
        {
          state: "failed",
          attemptCount: 1,
          lastAttemptedAt: expect.any(String),
          lastError: "Discord down",
          postCreatedAt: "2026-09-02T00:00:00.000Z",
        },
      ]);
      fail = false;
      await service.drain();
      expect(context.deliveries.queueCounts()).toEqual({ pending: 0, sending: 0, failed: 0 });
      expect(context.deliveries.listQueueByPostIds(["1"])).toMatchObject([
        { state: "sent", attemptCount: 2, lastError: null },
      ]);
      expect(context.deliveries.listRecent(10).map((entry) => entry.status)).toEqual([
        "sent",
        "failed",
      ]);
    } finally {
      context.db.close();
    }
  });

  test("投稿先の登録時刻より前は保存せず、未送信行は保持期限で消さない", async () => {
    const context = createTestContext();
    try {
      const targetId = addTarget(context, { handle: "example" });
      const route = context.routes.add({ targetId, guildId: "g", channelId: "c" }).route;
      setRouteCreatedAt(context, targetId, "2026-09-03T00:00:00.000Z");
      const sender = createRecordingSender();
      const service = new DeliveryService(context.routes, context.deliveries, sender);
      expect(
        await service.deliver({
          source: "internal_graphql",
          sourceRecordId: 1,
          targetId,
          postId: "old",
          postUrl: "https://x.com/example/status/old",
          createdAt: "2026-09-02T00:00:00.000Z",
          kinds: ["posts"],
          mediaTypes: [],
        }),
      ).toMatchObject({ filtered: 1, sent: 0 });
      enqueue(context, targetId, route.id, "pending", "2020-01-01T00:00:00.000Z");
      await applyRetentionInChunks({
        maintenance: context.maintenance,
        rawBefore: "2026-09-01T00:00:00.000Z",
        rowsBefore: "2026-09-01T00:00:00.000Z",
        auditBefore: "2026-09-01T00:00:00.000Z",
        watermarks: new Map(),
      });
      expect(context.deliveries.queueCounts().pending).toBe(1);
      expect(sender.sent).toEqual([]);
    } finally {
      context.db.close();
    }
  });

  test("移行時に既存のpendingとsent claimを状態ごとキューへ引き継ぐ", () => {
    const db = new Database(":memory:", { strict: true });
    try {
      db.exec(`
        PRAGMA foreign_keys = ON;
        CREATE TABLE schema_meta (version INTEGER NOT NULL) STRICT;
        INSERT INTO schema_meta VALUES (4);
        CREATE TABLE receivers (id INTEGER PRIMARY KEY) STRICT;
        CREATE TABLE watch_targets (id INTEGER PRIMARY KEY, handle TEXT NOT NULL) STRICT;
        CREATE TABLE routes (
          id INTEGER PRIMARY KEY, target_id INTEGER NOT NULL, created_at TEXT NOT NULL
        ) STRICT;
        CREATE TABLE delivery_claims (
          id INTEGER PRIMARY KEY, source TEXT NOT NULL, source_record_id INTEGER NOT NULL,
          route_id INTEGER NOT NULL, dedupe_key TEXT NOT NULL, claimed_at TEXT NOT NULL,
          state TEXT NOT NULL
        ) STRICT;
        CREATE TABLE internal_graphql_observations (
          id INTEGER PRIMARY KEY, target_id INTEGER NOT NULL, fetched_at TEXT NOT NULL,
          response_status INTEGER, error TEXT, parse_error TEXT
        ) STRICT;
        CREATE TABLE internal_graphql_observation_posts (
          id INTEGER PRIMARY KEY, observation_id INTEGER NOT NULL, post_id TEXT NOT NULL,
          is_target_author INTEGER NOT NULL
        ) STRICT;
        INSERT INTO watch_targets VALUES (1, 'example');
        INSERT INTO routes VALUES (1, 1, '2026-09-01T00:00:00.000Z');
        INSERT INTO delivery_claims VALUES (
          1, 'webpush', 9, 1, 'post:123', '2026-09-03T00:00:00.000Z', 'sent'
        );
        INSERT INTO delivery_claims VALUES (
          2, 'internal_graphql', 10, 1, 'post:456', '2026-09-03T00:01:00.000Z', 'pending'
        );
        INSERT INTO internal_graphql_observations VALUES (
          1, 1, '2026-09-02T00:00:00.000Z', 200, NULL, NULL
        );
        INSERT INTO internal_graphql_observation_posts VALUES (1, 1, 'known-1', 1);
      `);

      applyMigrations(db, 5);

      expect(
        db
          .query(
            `SELECT post_id AS postId, state, attempt_count AS attemptCount,
                    last_attempted_at AS lastAttemptedAt, post_url AS postUrl
             FROM delivery_queue
             ORDER BY post_id`,
          )
          .all(),
      ).toEqual([
        {
          postId: "123",
          state: "sent",
          attemptCount: 1,
          lastAttemptedAt: "2026-09-03T00:00:00.000Z",
          postUrl: "https://x.com/example/status/123",
        },
        {
          postId: "456",
          state: "pending",
          attemptCount: 0,
          lastAttemptedAt: null,
          postUrl: "https://x.com/example/status/456",
        },
      ]);
      expect(
        db
          .query(
            "SELECT not_before AS notBefore, known_post_ids_json AS knownPostIdsJson FROM backlog_progress",
          )
          .get(),
      ).toEqual({
        notBefore: "2026-09-02T00:00:00.000Z",
        knownPostIdsJson: '["known-1"]',
      });
    } finally {
      db.close();
    }
  });
});

function fastScheduler(): AdaptivePollScheduler {
  return new AdaptivePollScheduler([], Date.now(), {
    activeIntervalMs: 1,
    quietIntervalsMs: [1],
    errorIntervalsMs: [1],
    minimumRequestSpacingMs: 1,
    intervalJitterRatio: 0,
    resetJitterMs: 0,
  });
}

function post(postId: string) {
  return postAt(postId, `2026-09-03T00:00:0${postId}.000Z`);
}

function postAt(postId: string, createdAt: string) {
  return { ...timelinePost({ postId }), createdAt };
}

function page(
  posts: ReturnType<typeof post>[],
  bottomCursor: string | null,
  regularPostIds: string[],
  remaining: number,
): InternalTimelineFetchResult {
  return timelineResult({
    fetchedAt: "2026-09-03T00:00:10.000Z",
    completedAt: "2026-09-03T00:00:10.100Z",
    rateLimitLimit: 500,
    rateLimitRemaining: remaining,
    posts,
    regularPostIds,
    unpinnedPostIds: posts.map((value) => postIdAt(value.createdAt)),
    bottomCursor,
  });
}

function setRouteCreatedAtById(db: Database, routeId: number, createdAt: string): void {
  db.query("UPDATE routes SET created_at = $createdAt WHERE id = $routeId").run({
    routeId,
    createdAt,
  });
}

function seedSuccessfulObservation(
  db: Database,
  receiverId: number,
  targetId: number,
  postIds: string[],
  fetchedAt = "2026-09-02T00:00:00.000Z",
  cursor?: string,
): void {
  const observation = db
    .query(
      `INSERT INTO internal_graphql_observations (
       receiver_id, target_id, fetched_at, completed_at, query_id, endpoint,
       variables_json, features_json, response_status
     ) VALUES (
       $receiverId, $targetId, $fetchedAt, $fetchedAt,
       'q', 'https://x.com/graphql', $variablesJson, '{}', 200
     )
     RETURNING id`,
    )
    .get({
      receiverId,
      targetId,
      fetchedAt,
      variablesJson: JSON.stringify(cursor === undefined ? {} : { cursor }),
    }) as { id: number };
  for (const postId of postIds) {
    db.query(
      `INSERT INTO internal_graphql_observation_posts (
         observation_id, post_id, types_json, referenced_post_ids_json, is_new, is_target_author
       ) VALUES ($observationId, $postId, '["original"]', '[]', 1, 1)`,
    ).run({ observationId: observation.id, postId });
  }
}

function enqueue(
  context: ReturnType<typeof createTestContext>,
  targetId: number,
  routeId: number,
  postId: string,
  queuedAt = "2026-09-03T00:00:00.000Z",
): void {
  enqueueDelivery(context, {
    targetId,
    routeId,
    postId,
    postUrl: `https://x.com/example/status/${postId}`,
    kindsJson: '["posts"]',
    postCreatedAt: queuedAt,
    source: "internal_graphql",
    sourceRecordId: 1,
    queuedAt,
  });
}
