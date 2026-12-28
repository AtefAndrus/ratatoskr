import { describe, expect, test } from "bun:test";

import { DeliveryService } from "../src/services/deliveryService";
import { metrics } from "../src/utils/metrics";
import { xSnowflakeTimestampMs } from "../src/x/snowflake";
import {
  addTarget,
  createRecordingSender,
  createTestContext,
  postIdAt,
  setRouteCreatedAt,
} from "./helpers/database";

describe("DeliveryService", () => {
  test("Web Push と内部 GraphQL で同じ投稿を検出しても一度だけ送る", async () => {
    const context = createTestContext();
    try {
      const target = addTarget(context, { handle: "cloudflare" });
      context.routes.add({ targetId: target, guildId: "g", channelId: "discord-channel" });
      const sender = createRecordingSender();
      const service = new DeliveryService(context.routes, context.deliveries, sender);
      const common = {
        targetId: target,
        postId: "123",
        postUrl: "https://x.com/cloudflare/status/123",
        kinds: ["posts"] as const,
        mediaTypes: [],
      };

      const results = await Promise.all([
        service.deliver({ ...common, source: "webpush", sourceRecordId: 1 }),
        service.deliver({ ...common, source: "internal_graphql", sourceRecordId: 2 }),
      ]);

      expect(sender.sent).toEqual(["discord-channel:https://x.com/cloudflare/status/123"]);
      expect(results).toEqual([
        { queued: 1, skipped: 0, filtered: 0 },
        { queued: 0, skipped: 1, filtered: 0 },
      ]);
      expect(
        context.deliveries
          .listRecent(10)
          .map((delivery) => `${delivery.source}:${delivery.status}`)
          .toSorted(),
      ).toEqual(["internal_graphql:skipped_duplicate", "webpush:sent"]);
    } finally {
      context.db.close();
    }
  });

  test("同じ経路で再観測した投稿は未投入なら送り、送信済みなら重複と除外を記録しない", async () => {
    const context = createTestContext();
    metrics.reset();
    try {
      const target = addTarget(context, { handle: "example" });
      context.routes.add({
        targetId: target,
        guildId: "g",
        channelId: "c",
        kinds: { replies: false },
      });
      const sender = createRecordingSender();
      const service = new DeliveryService(context.routes, context.deliveries, sender);
      const reobserved = (postId: string, kinds: readonly ("posts" | "replies")[]) => ({
        source: "internal_graphql" as const,
        sourceRecordId: 1,
        targetId: target,
        postId,
        postUrl: `https://x.com/example/status/${postId}`,
        kinds,
        mediaTypes: [],
        reobserved: true,
      });

      expect(await service.deliver(reobserved("1", ["posts"]))).toEqual({
        queued: 1,
        skipped: 0,
        filtered: 0,
      });
      expect(
        await service.deliverBatch(
          [reobserved("1", ["posts"]), reobserved("2", ["posts"]), reobserved("3", ["replies"])],
          new Date().toISOString(),
        ),
      ).toEqual({ queued: 1, skipped: 1, filtered: 1 });
      await service.waitForIdle();
      expect(context.deliveries.listRecent(10, "sent")).toHaveLength(2);

      expect(sender.sent).toEqual([
        "c:https://x.com/example/status/1",
        "c:https://x.com/example/status/2",
      ]);
      expect(context.deliveries.listRecent(10, "skipped_duplicate")).toEqual([]);
      expect(metrics.snapshot().counters["delivery.skipped_duplicate"]).toBeUndefined();
      expect(metrics.snapshot().counters["delivery.filtered"]).toBeUndefined();
    } finally {
      metrics.reset();
      context.db.close();
    }
  });

  test("初めて見る重複は、経路ごとに記録して数える", async () => {
    const context = createTestContext();
    metrics.reset();
    try {
      const targetId = addTarget(context, { handle: "example" });
      const routeIds = ["c1", "c2"].map(
        (channelId) => context.routes.add({ targetId, guildId: "g", channelId }).route.id,
      );
      const service = new DeliveryService(
        context.routes,
        context.deliveries,
        createRecordingSender(),
      );
      const post = (postId: string) => ({
        source: "internal_graphql" as const,
        sourceRecordId: 1,
        targetId,
        postId,
        postUrl: `https://x.com/example/status/${postId}`,
        kinds: ["posts"] as const,
        mediaTypes: [],
      });

      expect(await service.deliverBatch([post("1")], new Date().toISOString())).toEqual({
        queued: 2,
        skipped: 0,
        filtered: 0,
      });
      expect(metrics.snapshot().counters["delivery.skipped_duplicate"]).toBeUndefined();
      expect(await service.deliverBatch([post("1"), post("2")], new Date().toISOString())).toEqual({
        queued: 2,
        skipped: 2,
        filtered: 0,
      });
      await service.waitForIdle();

      expect(context.deliveries.listRecent(10, "sent")).toHaveLength(4);
      expect(
        context.deliveries
          .listRecent(10, "skipped_duplicate")
          .map((delivery) => delivery.routeId)
          .toSorted((a, b) => a - b),
      ).toEqual(routeIds);
      expect(metrics.snapshot().counters["delivery.skipped_duplicate"]).toBe(2);
    } finally {
      metrics.reset();
      context.db.close();
    }
  });

  test("送信済みの記録だけが残る投稿は、重複として記録して送らない", async () => {
    const context = createTestContext();
    try {
      const targetId = addTarget(context, { handle: "example" });
      context.routes.add({ targetId, guildId: "g", channelId: "c" });
      const sender = createRecordingSender();
      const service = new DeliveryService(context.routes, context.deliveries, sender);
      const post = {
        source: "internal_graphql" as const,
        sourceRecordId: 1,
        targetId,
        postId: "1",
        postUrl: "https://x.com/example/status/1",
        kinds: ["posts"] as const,
        mediaTypes: [],
      };
      await service.deliver(post);
      await service.waitForIdle();
      // 送信キューの表ができる前の DB には、重複排除の記録だけがある。
      context.db.run("DELETE FROM delivery_queue");

      expect(await service.deliver(post)).toEqual({ queued: 0, skipped: 1, filtered: 0 });
      await service.waitForIdle();
      expect(sender.sent).toHaveLength(1);
      expect(context.deliveries.listRecent(10, "skipped_duplicate")).toHaveLength(1);
    } finally {
      context.db.close();
    }
  });

  test("投入と一緒に行う保存が失敗したら、投入も重複の記録も残さず、送らない", async () => {
    const context = createTestContext();
    metrics.reset();
    try {
      const targetId = addTarget(context, { handle: "example" });
      context.routes.add({ targetId, guildId: "g", channelId: "c" });
      const sender = createRecordingSender();
      const service = new DeliveryService(context.routes, context.deliveries, sender);
      const post = (postId: string) => ({
        source: "internal_graphql" as const,
        sourceRecordId: 1,
        targetId,
        postId,
        postUrl: `https://x.com/example/status/${postId}`,
        kinds: ["posts"] as const,
        mediaTypes: [],
      });
      await service.deliver(post("1"));

      await expect(
        service.deliverBatch([post("1"), post("2")], new Date().toISOString(), () => {
          expect(context.deliveries.queueCounts().pending).toBe(1);
          expect(context.deliveries.listRecent(10, "skipped_duplicate")).toHaveLength(1);
          throw new Error("save failed");
        }),
      ).rejects.toThrow("save failed");

      expect(context.deliveries.queueCounts()).toEqual({ pending: 0, sending: 0, failed: 0 });
      expect(context.deliveries.listRecent(10, "skipped_duplicate")).toEqual([]);
      expect(metrics.snapshot().counters["delivery.skipped_duplicate"]).toBeUndefined();
      expect(sender.sent).toEqual(["c:https://x.com/example/status/1"]);
      expect(await service.deliver(post("2"))).toMatchObject({ queued: 1, skipped: 0 });
    } finally {
      metrics.reset();
      context.db.close();
    }
  });

  test("メディアで除外した投稿の計数は初出だけに付け、再観測では数えない", async () => {
    const context = createTestContext();
    metrics.reset();
    try {
      const target = addTarget(context, { handle: "example" });
      context.routes.add({ targetId: target, guildId: "g", channelId: "c", mediaFilter: "photo" });
      const service = new DeliveryService(
        context.routes,
        context.deliveries,
        createRecordingSender(),
      );
      const post = (postId: string, mediaTypes: [] | null, reobserved: boolean) => ({
        source: "internal_graphql" as const,
        sourceRecordId: 1,
        targetId: target,
        postId,
        postUrl: `https://x.com/example/status/${postId}`,
        kinds: ["posts"] as const,
        mediaTypes,
        reobserved,
      });
      await service.deliverBatch(
        [post("1", [], true), post("2", null, true)],
        new Date().toISOString(),
      );
      const afterReobserved = metrics.snapshot().counters;
      expect(afterReobserved["delivery.filtered"]).toBeUndefined();
      expect(afterReobserved["delivery.filtered_media"]).toBeUndefined();
      expect(afterReobserved["delivery.media_unknown"]).toBeUndefined();

      await service.deliverBatch(
        [post("1", [], false), post("2", null, false)],
        new Date().toISOString(),
      );
      expect(metrics.snapshot().counters).toMatchObject({
        "delivery.filtered": 2,
        "delivery.filtered_media": 2,
        "delivery.media_unknown": 1,
      });
    } finally {
      metrics.reset();
      context.db.close();
    }
  });

  test("送信失敗時は claim を解放して再送できる", async () => {
    const context = createTestContext();
    try {
      const target = addTarget(context, { handle: "example" });
      const { route } = context.routes.add({ targetId: target, guildId: "g", channelId: "c1" });
      let shouldFail = true;
      const sender = {
        async sendPostUrl(): Promise<{ messageId: string; embedLinks: null }> {
          if (shouldFail) throw new Error("Discord down");
          return { messageId: "m", embedLinks: null };
        },
      };
      const service = new DeliveryService(context.routes, context.deliveries, sender);
      const post = {
        source: "webpush" as const,
        sourceRecordId: 1,
        targetId: target,
        postId: "1",
        postUrl: "u",
        kinds: ["posts"] as const,
        mediaTypes: [],
      };

      expect(await service.deliver(post)).toEqual({ queued: 1, skipped: 0, filtered: 0 });
      await service.waitForIdle();
      shouldFail = false;
      expect(await service.deliver(post)).toEqual({ queued: 1, skipped: 0, filtered: 0 });
      await service.waitForIdle();
      expect(context.deliveries.listRecent(10, "sent")).toHaveLength(1);
      expect(context.deliveries.queueState(route.id, "1")).toBe("sent");
      expect(context.deliveries.listRecent(10, "failed")).toHaveLength(1);
    } finally {
      context.db.close();
    }
  });

  test("送り直しだけを同じ送信として渡し、URL が同じリポストや別の投稿先への送信と区別する", async () => {
    const context = createTestContext();
    try {
      const targets = ["1", "2"].map((userId) =>
        addTarget(context, { userId, handle: `user${userId}` }),
      );
      for (const targetId of targets) {
        context.routes.add({ targetId, guildId: "g", channelId: "c" });
      }
      const sendKeys: string[] = [];
      const service = new DeliveryService(context.routes, context.deliveries, {
        async sendPostUrl(_channelId, _postUrl, sendKey) {
          sendKeys.push(sendKey);
          if (sendKeys.length === 1) throw new Error("timeout");
          return { messageId: "m", embedLinks: null };
        },
      });
      const deliver = async (targetId: number, postId: string): Promise<void> => {
        await service.deliver({
          targetId,
          postId,
          postUrl: "https://x.com/user1/status/10",
          kinds: ["posts"],
          mediaTypes: [],
          source: "internal_graphql",
          sourceRecordId: 1,
        });
      };

      await deliver(targets[0]!, "10");
      await deliver(targets[0]!, "10");
      await deliver(targets[0]!, "11");
      await deliver(targets[1]!, "10");

      expect(sendKeys).toHaveLength(4);
      expect(sendKeys[1]).toBe(sendKeys[0]);
      expect(new Set(sendKeys).size).toBe(3);
    } finally {
      context.db.close();
    }
  });

  test("再試行ループは DB の例外で止まらず、次の周回で失敗した行を送る", async () => {
    const context = createTestContext();
    try {
      const target = addTarget(context, { handle: "example" });
      context.routes.add({ targetId: target, guildId: "g", channelId: "c1" });
      const controller = new AbortController();
      let shouldFail = true;
      const sent: string[] = [];
      const sender = {
        async sendPostUrl(channelId: string, postUrl: string) {
          if (shouldFail) throw new Error("Discord down");
          sent.push(`${channelId}:${postUrl}`);
          controller.abort();
          return { messageId: "m", embedLinks: null };
        },
      };
      const service = new DeliveryService(context.routes, context.deliveries, sender);
      await service.deliver({
        source: "webpush",
        sourceRecordId: 1,
        targetId: target,
        postId: "1",
        postUrl: "u",
        kinds: ["posts"],
        mediaTypes: [],
      });
      await service.waitForIdle();
      shouldFail = false;
      const listReadyKeys = context.deliveries.listReadyKeys.bind(context.deliveries);
      let calls = 0;
      context.deliveries.listReadyKeys = () => {
        calls += 1;
        if (calls === 1) throw new Error("database is locked");
        return listReadyKeys();
      };

      await service.run(controller.signal, 0);

      expect(calls).toBe(2);
      expect(sent).toEqual(["c1:u"]);
    } finally {
      context.db.close();
    }
  });

  test("同じ対象を複数チャンネルへ、同じチャンネルへ複数対象を送る", async () => {
    const context = createTestContext();
    try {
      const a = addTarget(context, { handle: "a" });
      const b = addTarget(context, { handle: "b" });
      context.routes.add({ targetId: a, guildId: "g", channelId: "c1" });
      context.routes.add({ targetId: a, guildId: "g", channelId: "c2" });
      context.routes.add({ targetId: b, guildId: "g", channelId: "c1" });
      const sender = createRecordingSender();
      const service = new DeliveryService(context.routes, context.deliveries, sender);

      await service.deliver({
        source: "webpush",
        sourceRecordId: 1,
        targetId: a,
        postId: "1",
        postUrl: "a1",
        kinds: ["posts"],
        mediaTypes: [],
      });
      await service.deliver({
        source: "webpush",
        sourceRecordId: 2,
        targetId: b,
        postId: "2",
        postUrl: "b2",
        kinds: ["posts"],
        mediaTypes: [],
      });

      await service.waitForIdle();
      expect(sender.sent).toEqual(["c1:a1", "c2:a1", "c1:b2"]);
    } finally {
      context.db.close();
    }
  });

  test("投稿時刻の無い投稿は ID から時刻を復元し、投稿先より古いか復元できなければ送らない", async () => {
    const context = createTestContext();
    try {
      const targetId = addTarget(context, { handle: "example" });
      context.routes.add({ targetId, guildId: "g", channelId: "c" });
      setRouteCreatedAt(context, targetId, "2026-09-03T00:00:00.000Z");
      const sender = createRecordingSender();
      const service = new DeliveryService(context.routes, context.deliveries, sender);
      const before = postIdAt("2026-09-02T00:00:00.000Z");
      const after = postIdAt("2026-09-04T00:00:00.000Z");

      const result = await service.deliverBatch(
        [before, after, "unknown"].map((postId) => ({
          source: "internal_graphql" as const,
          sourceRecordId: 1,
          targetId,
          postId,
          postUrl: `https://x.com/example/status/${postId}`,
          createdAt: null,
          kinds: ["posts"] as const,
          mediaTypes: [],
        })),
        "2026-09-05T00:00:00.000Z",
      );

      await service.waitForIdle();
      expect(result).toEqual({ queued: 1, skipped: 0, filtered: 2 });
      expect(sender.sent).toEqual([`c:https://x.com/example/status/${after}`]);
    } finally {
      context.db.close();
    }
  });

  test("投稿先と同じ秒の返信は ID で時刻を補い作成時刻以降だけ送る", async () => {
    const context = createTestContext();
    try {
      const targetId = addTarget(context, { handle: "example" });
      context.routes.add({ targetId, guildId: "g", channelId: "c" });
      setRouteCreatedAt(context, targetId, "2026-09-04T01:25:00.100Z");
      const sender = createRecordingSender();
      const service = new DeliveryService(context.routes, context.deliveries, sender);
      const ids = ["099", "100", "232"].map((ms) => postIdAt(`2026-09-04T01:25:00.${ms}Z`));
      await service.deliverBatch(
        ids.map((postId) => ({
          source: "internal_graphql" as const,
          sourceRecordId: 1,
          targetId,
          postId,
          postUrl: `https://x.com/example/status/${postId}`,
          createdAt: "2026-09-04T01:25:00.000Z",
          kinds: ["replies"] as const,
          mediaTypes: [],
        })),
        "2026-09-05T00:00:00.000Z",
      );
      await service.waitForIdle();
      expect(context.deliveries.listRecent(10, "sent")).toHaveLength(2);
      expect(sender.sent).toEqual(ids.slice(1).map((id) => `c:https://x.com/example/status/${id}`));
    } finally {
      context.db.close();
    }
  });

  test("X の Snowflake から投稿時刻を復元する", () => {
    expect(xSnowflakeTimestampMs("2095684520301461802")).toBe(
      new Date("2026-09-04T01:25:00.232Z").getTime(),
    );
    expect(xSnowflakeTimestampMs("abc")).toBeNull();
  });

  test("FxEmbed 系で Embed Links がある送信だけ修復を予約する", async () => {
    const context = createTestContext();
    metrics.reset();
    try {
      const targetId = addTarget(context);
      context.routes.add({ targetId, guildId: "g", channelId: "c" });
      const scheduled: Array<{ channelId: string; messageId: string; sentAtMs: number }> = [];
      let embedLinks: boolean | null = true;
      const service = new DeliveryService(
        context.routes,
        context.deliveries,
        {
          async sendPostUrl() {
            return { messageId: "m", embedLinks };
          },
        },
        context.guildSettings,
        { schedule: (target) => scheduled.push(target) },
      );
      const post = (postId: string) => ({
        source: "webpush" as const,
        sourceRecordId: Number(postId),
        targetId,
        postId,
        postUrl: `https://x.com/example/status/${postId}`,
        kinds: ["posts"] as const,
        mediaTypes: [],
      });
      await service.deliver(post("1"));
      context.guildSettings.setLinkDomain("g", "fixupx.com");
      const before = Date.now();
      await service.deliver(post("2"));
      expect(scheduled).toHaveLength(1);
      expect(scheduled[0]).toMatchObject({ channelId: "c", messageId: "m" });
      expect(scheduled[0]!.sentAtMs).toBeGreaterThanOrEqual(before);
      embedLinks = false;
      await service.deliver(post("3"));
      embedLinks = null;
      context.guildSettings.setLinkDomain("g", "fixvx.com");
      await service.deliver(post("4"));
      expect(scheduled).toHaveLength(1);
      expect(metrics.snapshot().counters["embed_repair.ineligible"]).toBe(2);
    } finally {
      context.db.close();
      metrics.reset();
    }
  });

  test("修復の予約が例外を投げても送信済みのままで再送しない", async () => {
    const context = createTestContext();
    try {
      const targetId = addTarget(context);
      const route = context.routes.add({ targetId, guildId: "g", channelId: "c" });
      context.guildSettings.setLinkDomain("g", "fixupx.com");
      let sends = 0;
      const service = new DeliveryService(
        context.routes,
        context.deliveries,
        {
          async sendPostUrl() {
            sends += 1;
            return { messageId: "m", embedLinks: true };
          },
        },
        context.guildSettings,
        {
          schedule() {
            throw new Error("schedule failed");
          },
        },
      );
      const result = await service.deliver({
        source: "webpush",
        sourceRecordId: 1,
        targetId,
        postId: "1",
        postUrl: "https://x.com/example/status/1",
        kinds: ["posts"],
        mediaTypes: [],
      });
      await service.drain();
      expect(result).toEqual({ queued: 1, skipped: 0, filtered: 0 });
      expect(sends).toBe(1);
      expect(context.deliveries.queueState(route.route.id, "1")).toBe("sent");
    } finally {
      context.db.close();
    }
  });
});
