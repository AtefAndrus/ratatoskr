import { afterEach, describe, expect, jest, setSystemTime, test } from "bun:test";

import type { QueuedDelivery } from "../src/db/repositories/deliveries";
import { DeliveryService } from "../src/services/deliveryService";
import {
  addTarget,
  createRecordingSender,
  createTestContext,
  enqueueDelivery,
  setRouteCreatedAt,
  type TestContext,
} from "./helpers/database";
import { advanceTimers, flushPromises } from "./helpers/timers";

const NOW = new Date("2026-09-05T00:00:00.000Z");
const SENT_ONCE = ["c:https://x.com/example/status/1"];

describe("送信の結果の保存", () => {
  for (const removeSending of [false, true]) {
    test(`投稿先を消してキューの番号を使い回しても、新着を投入順に一度ずつ試す (送信中の投稿先も削除: ${removeSending})`, async () => {
      await withRoute(async (context, routeId, targetId) => {
        const other = addTarget(context, { handle: "other" });
        context.routes.add({ targetId: other, guildId: "g", channelId: "other" });
        setRouteCreatedAt(context, other, "2026-09-01T00:00:00Z");
        setRouteCreatedAt(context, targetId, "2026-09-01T00:00:00Z");
        const gate = Promise.withResolvers<void>();
        const calls: string[] = [];
        const service = new DeliveryService(context.routes, context.deliveries, {
          async sendPostUrl(_, url) {
            calls.push(url);
            await gate.promise;
            throw new Error("Discord down");
          },
        });
        const submit = (postId: string, target = targetId) =>
          service.deliver(
            {
              targetId: target,
              postId,
              postUrl: postId,
              source: "webpush",
              sourceRecordId: Number(postId),
              kinds: ["posts"],
              mediaTypes: [],
            },
            NOW.toISOString(),
          );
        await submit("1");
        await submit("2", other);
        const old = context.deliveries.listQueueByPostIds(["2"])[0]!;
        expect(context.deliveries.queueState(routeId, "1")).toBe("sending");
        context.routes.remove(other, "other");
        if (removeSending) {
          context.routes.remove(targetId, "c");
          context.routes.add({ targetId, guildId: "g", channelId: "new" });
          setRouteCreatedAt(context, targetId, "2026-09-01T00:00:00Z");
        }
        await submit("5");
        await submit("4");
        const reused = removeSending ? "4" : "5";
        expect(context.deliveries.listQueueByPostIds([reused])[0]?.id).toBe(old.id);
        expect(context.deliveries.claimQueued(old, NOW.toISOString())).toBeNull();
        gate.resolve();
        await service.waitForIdle();
        expect(calls).toEqual(["1", "5", "4"]);
        expect(
          context.deliveries.listQueueByPostIds(["5", "4"]).map((row) => row.attemptCount),
        ).toEqual([1, 1]);
      });
    });
  }

  test("定期再送の途中で失敗分を再検出したら、先に投入した新着に続けて一度だけ送る", async () => {
    await withRoute(async (context, routeId, targetId) => {
      setRouteCreatedAt(context, targetId, "2026-09-01T00:00:00Z");
      enqueue(context, targetId, routeId, "1");
      const failed = claim(context, targetId, routeId, "2");
      context.deliveries.recordAttempt(failed, {
        status: "failed",
        error: "Discord down",
        finishedAt: NOW.toISOString(),
      });
      const gate = Promise.withResolvers<void>();
      const calls: string[] = [];
      const service = new DeliveryService(context.routes, context.deliveries, {
        async sendPostUrl(_, url) {
          calls.push(url.split("/").at(-1) ?? "");
          await gate.promise;
          throw new Error("Discord down");
        },
      });
      const retry = service.drain();
      expect(context.deliveries.queueState(routeId, "1")).toBe("sending");
      for (const postId of ["3", "2"]) {
        await service.deliver({
          targetId,
          postId,
          postUrl: postId,
          createdAt: NOW.toISOString(),
          source: "webpush",
          sourceRecordId: Number(postId),
          kinds: ["posts"],
          mediaTypes: [],
        });
      }
      gate.resolve();
      await retry;
      await service.waitForIdle();
      expect(calls).toEqual(["1", "3", "2"]);
    });
  });

  test("定期再送の順番待ち中に失敗した分は次の周回に回し、新着は投入順に送る", async () => {
    jest.useFakeTimers({ now: NOW });
    await withRoute(async (context, routeId, targetId) => {
      setRouteCreatedAt(context, targetId, "2026-09-01T00:00:00Z");
      const gate = Promise.withResolvers<void>();
      const calls: string[] = [];
      const service = new DeliveryService(context.routes, context.deliveries, {
        async sendPostUrl(_, url) {
          calls.push(url);
          await gate.promise;
          throw new Error("Discord down");
        },
      });
      const submit = (postId: string) =>
        service.deliver({
          targetId,
          postId,
          postUrl: postId,
          createdAt: new Date(NOW.getTime() + Number(postId) * 1000).toISOString(),
          source: "webpush",
          sourceRecordId: Number(postId),
          kinds: ["posts"],
          mediaTypes: [],
        });
      const stop = new AbortController();
      const running = service.run(stop.signal);
      try {
        await flushPromises();
        await submit("1");
        await advanceTimers(30_000);
        expect(context.deliveries.queueState(routeId, "1")).toBe("sending");
        await submit("3");
        await submit("2");
        gate.resolve();
        await advanceTimers(29_999);
        expect(calls).toEqual(["1", "3", "2"]);
        await advanceTimers(1);
        expect(calls).toEqual(["1", "3", "2", "1", "2", "3"]);
        expect(states(context)).toEqual({ "1": "failed", "2": "failed", "3": "failed" });
      } finally {
        stop.abort();
        gate.resolve();
        await running;
      }
    });
  });

  test("再送中に投入した投稿を投入順に送り、再送終了から 30 秒後に次の再送を始める", async () => {
    jest.useFakeTimers({ now: NOW });
    await withRoute(async (context, routeId, targetId) => {
      setRouteCreatedAt(context, targetId, "2026-09-01T00:00:00Z");
      enqueue(context, targetId, routeId, "4");
      enqueue(context, targetId, routeId, "1");
      context.db.run(
        "UPDATE delivery_queue SET post_created_at = '2026-09-04T00:00:00.000Z' WHERE post_id = '1'",
      );
      const gate = Promise.withResolvers<void>();
      const calls: string[] = [];
      const service = new DeliveryService(context.routes, context.deliveries, {
        async sendPostUrl(_, url) {
          calls.push(url.split("/").at(-1) ?? "");
          if (calls.length === 1) {
            await gate.promise;
            throw new Error("Discord down");
          }
          return { messageId: "m", embedLinks: null };
        },
      });
      const stop = new AbortController();
      const running = service.run(stop.signal);
      try {
        for (const postId of ["3", "2"]) {
          await service.deliver({
            targetId,
            postId,
            postUrl: postId,
            source: "webpush",
            sourceRecordId: Number(postId),
            kinds: ["posts"],
            mediaTypes: [],
          });
        }
        await advanceTimers(31_000);
        expect(calls).toEqual(["1"]);
        gate.resolve();
        await advanceTimers(29_999);
        expect(calls).toEqual(["1", "4", "3", "2"]);
        await advanceTimers(1);
        expect(calls).toEqual(["1", "4", "3", "2", "1"]);
      } finally {
        stop.abort();
        gate.resolve();
        await running;
      }
    });
  });

  test("停止時は送信中の結果を保存し、停止中の投入と未着手の行は次回に残す", async () => {
    await withRoute(async (context, routeId, targetId) => {
      enqueue(context, targetId, routeId, "1");
      enqueue(context, targetId, routeId, "2");
      const gate = Promise.withResolvers<void>();
      const service = new DeliveryService(context.routes, context.deliveries, {
        async sendPostUrl() {
          await gate.promise;
          return { messageId: "m", embedLinks: null };
        },
      });
      const stop = new AbortController();
      let finished = false;
      const running = service.run(stop.signal).finally(() => {
        finished = true;
      });
      stop.abort();
      await service.deliver({
        targetId,
        postId: "3",
        postUrl: "3",
        source: "webpush",
        sourceRecordId: 3,
        kinds: ["posts"],
        mediaTypes: [],
      });
      expect(states(context)).toEqual({ "1": "sending", "2": "pending", "3": "pending" });
      await flushPromises();
      expect(finished).toBe(false);
      gate.resolve();
      await running;
      expect(states(context)).toEqual({ "1": "sent", "2": "pending", "3": "pending" });
      await new DeliveryService(
        context.routes,
        context.deliveries,
        createRecordingSender(),
      ).drain();
      expect(states(context)).toEqual({ "1": "sent", "2": "sent", "3": "sent" });
    });
  });

  test("停止の指示を受けた後で始めたら、投入だけして送らない", async () => {
    await withRoute(async (context, routeId, targetId) => {
      setRouteCreatedAt(context, targetId, "2026-09-01T00:00:00Z");
      const sender = createRecordingSender();
      const service = new DeliveryService(context.routes, context.deliveries, sender);
      const stop = new AbortController();
      stop.abort();
      await service.run(stop.signal);
      await deliverPost(service, targetId, "1");
      await flushPromises();
      expect(sender.sent).toEqual([]);
      expect(context.deliveries.queueState(routeId, "1")).toBe("pending");
    });
  });

  test("停止は、定期再送の外で始めた送信の結果を保存するまで終わらない", async () => {
    await withRunningSend(async ({ context, stop, running, gate }) => {
      let finished = false;
      void running.finally(() => {
        finished = true;
      });
      stop.abort();
      await flushPromises();
      expect(finished).toBe(false);
      gate.resolve();
      await running;
      expect(states(context)).toEqual({ "1": "sent" });
    });
  });

  test("停止の指示の後の再送の呼び出しは、送信中の投稿を待たずに返る", async () => {
    await withRunningSend(async ({ service, stop, gate }) => {
      stop.abort();
      let returned = false;
      const retry = service.drain().finally(() => {
        returned = true;
      });
      await flushPromises();
      expect(returned).toBe(true);
      gate.resolve();
      await retry;
    });
  });

  test("停止の前から順番を待っていた定期再送は、停止の後にキューの行を変えない", async () => {
    await withRunningSend(async ({ context, routeId, targetId, service, stop, running, gate }) => {
      // 送信していたプロセスが止まって残った行。定期再送が走れば、送信待ちに戻す。
      claim(context, targetId, routeId, "2", "2026-09-05T00:00:00.000Z");
      context.db.run(
        "UPDATE delivery_queue SET updated_at = '2000-01-01T00:00:00.000Z' WHERE post_id = '2'",
      );
      const retry = service.drain();
      stop.abort();
      gate.resolve();
      await retry;
      await running;
      expect(states(context)).toEqual({ "1": "sent", "2": "sending" });
    });
  });
  afterEach(() => {
    jest.useRealTimers();
    setSystemTime();
  });

  test("成功を保存できなくても同じ回の残りを送り、次の周回で送り直さずに保存する", async () => {
    await withRoute(async (context, routeId, targetId) => {
      enqueue(context, targetId, routeId, "1");
      enqueue(context, targetId, routeId, "2");
      const restore = failSaving(context, 1);
      const sender = createRecordingSender();
      const service = new DeliveryService(context.routes, context.deliveries, sender);

      await service.drain();

      expect(sender.sent).toEqual([...SENT_ONCE, "c:https://x.com/example/status/2"]);
      expect(states(context)).toEqual({ "1": "sending", "2": "sent" });
      restore();
      await service.drain();

      expect(sender.sent).toHaveLength(2);
      expect(states(context)).toEqual({ "1": "sent", "2": "sent" });
      expect(context.deliveries.listRecent(10).map((entry) => entry.status)).toEqual([
        "sent",
        "sent",
      ]);
    });
  });

  test("失敗を保存できなくても、次の周回で保存して送り直す", async () => {
    await withRoute(async (context, routeId, targetId) => {
      enqueue(context, targetId, routeId, "1");
      failSaving(context, 1);
      const recording = createRecordingSender();
      let fails = 1;
      const service = new DeliveryService(context.routes, context.deliveries, {
        async sendPostUrl(channelId, postUrl, sendKey) {
          if (fails-- > 0) throw new Error("Discord down");
          return await recording.sendPostUrl(channelId, postUrl, sendKey);
        },
      });

      await service.drain();
      expect(states(context)).toEqual({ "1": "sending" });
      await service.drain();

      expect(recording.sent).toEqual(SENT_ONCE);
      expect(states(context)).toEqual({ "1": "sent" });
      expect(context.deliveries.listRecent(10).map((entry) => entry.status)).toEqual([
        "sent",
        "failed",
      ]);
    });
  });

  test("保存できない間は、時間が過ぎても自分が送った行を回収しない", async () => {
    await withRoute(async (context, routeId, targetId) => {
      setSystemTime(NOW);
      enqueue(context, targetId, routeId, "1");
      const restore = failSaving(context, Number.POSITIVE_INFINITY);
      const sender = createRecordingSender();
      const service = new DeliveryService(context.routes, context.deliveries, sender);
      await service.drain();

      setSystemTime(after(60 * 60_000));
      await service.drain();
      expect(sender.sent).toEqual(SENT_ONCE);
      expect(states(context)).toEqual({ "1": "sending" });

      restore();
      await service.drain();
      expect(sender.sent).toEqual(SENT_ONCE);
      expect(states(context)).toEqual({ "1": "sent" });
    });
  });

  test("停止の後に終わった送信の結果も、停止の処理で保存し直せる", async () => {
    await withRoute(async (context, routeId, targetId) => {
      enqueue(context, targetId, routeId, "1");
      enqueue(context, targetId, routeId, "2");
      failSaving(context, 2);
      const service = new DeliveryService(
        context.routes,
        context.deliveries,
        createRecordingSender(),
      );
      await service.drain();

      service.saveUnsavedOutcomes();

      expect(states(context)).toEqual({ "1": "sent", "2": "sent" });
      expect(claimStates(context)).toEqual(["sent", "sent"]);
    });
  });

  test("保存し直すまで行を更新し続け、ほかのプロセスに回収させない", async () => {
    await withRoute(async (context, routeId, targetId) => {
      jest.useFakeTimers({ now: NOW });
      enqueue(context, targetId, routeId, "1");
      const restore = failSaving(context, Number.POSITIVE_INFINITY);
      const service = new DeliveryService(
        context.routes,
        context.deliveries,
        createRecordingSender(),
      );
      await service.drain();
      const other = createRecordingSender();

      jest.advanceTimersByTime(10 * 60_000);
      await new DeliveryService(context.routes, context.deliveries, other).drain();
      expect(other.sent).toEqual([]);

      restore();
      jest.advanceTimersByTime(30_000);
      expect(states(context)).toEqual({ "1": "sent" });
      expect(jest.getTimerCount()).toBe(0);
    });
  });

  test("ほかの行の結果を保存できても、保存できていない行の更新を止めない", async () => {
    await withRoute(async (context, routeId, targetId) => {
      jest.useFakeTimers({ now: NOW });
      enqueue(context, targetId, routeId, "1");
      enqueue(context, targetId, routeId, "2");
      failSaving(context, 1);
      const service = new DeliveryService(
        context.routes,
        context.deliveries,
        createRecordingSender(),
      );
      await service.drain();
      expect(states(context)).toEqual({ "1": "sending", "2": "sent" });

      jest.advanceTimersByTime(30_000);

      expect(states(context)).toEqual({ "1": "sent", "2": "sent" });
      expect(jest.getTimerCount()).toBe(0);
    });
  });

  test("送信が長引いている間は行を更新し続け、ほかのプロセスに回収させない", async () => {
    await withRoute(async (context, routeId, targetId) => {
      jest.useFakeTimers({ now: NOW });
      enqueue(context, targetId, routeId, "1");
      let finish: (() => void) | undefined;
      const sending = new DeliveryService(context.routes, context.deliveries, {
        async sendPostUrl() {
          await new Promise<void>((resolve) => {
            finish = resolve;
          });
          return { messageId: "m", embedLinks: null };
        },
      });
      const other = createRecordingSender();
      const drained = sending.drain();

      jest.advanceTimersByTime(10 * 60_000);
      await new DeliveryService(context.routes, context.deliveries, other).drain();
      expect(other.sent).toEqual([]);

      finish?.();
      await drained;
      expect(states(context)).toEqual({ "1": "sent" });
    });
  });

  test("前の送信を終えた後でも、長引く送信の間は行を更新し続ける", async () => {
    await withRoute(async (context, routeId, targetId) => {
      jest.useFakeTimers({ now: NOW });
      const accepted = Promise.withResolvers<void>();
      const sending = new DeliveryService(context.routes, context.deliveries, {
        async sendPostUrl(_channelId, postUrl) {
          if (postUrl.endsWith("/2")) await accepted.promise;
          return { messageId: "m", embedLinks: null };
        },
      });
      enqueue(context, targetId, routeId, "1");
      await sending.drain();
      enqueue(context, targetId, routeId, "2");
      const drained = sending.drain();
      const other = createRecordingSender();

      jest.advanceTimersByTime(10 * 60_000);
      await new DeliveryService(context.routes, context.deliveries, other).drain();
      expect(other.sent).toEqual([]);

      accepted.resolve();
      await drained;
      expect(states(context)).toEqual({ "1": "sent", "2": "sent" });
    });
  });

  test("送信中の行の更新に失敗しても、例外を外へ出さずに送信の結果を保存する", async () => {
    await withRoute(async (context, routeId, targetId) => {
      jest.useFakeTimers({ now: NOW });
      enqueue(context, targetId, routeId, "1");
      let touches = 0;
      context.deliveries.touchSending = () => {
        touches += 1;
        throw new Error("database is locked");
      };
      const accepted = Promise.withResolvers<{ messageId: string; embedLinks: null }>();
      const service = new DeliveryService(context.routes, context.deliveries, {
        sendPostUrl: async () => await accepted.promise,
      });
      const drained = service.drain();

      expect(() => jest.advanceTimersByTime(30_000)).not.toThrow();
      expect(touches).toBeGreaterThan(0);

      accepted.resolve({ messageId: "m", embedLinks: null });
      await drained;
      expect(states(context)).toEqual({ "1": "sent" });
    });
  });
});

describe("同じ DB を開いた別のプロセス", () => {
  test("送信を待つ間に別のプロセスが送った行は、送り直さない", async () => {
    await withRoute(async (context, routeId, targetId) => {
      enqueue(context, targetId, routeId, "1");
      enqueue(context, targetId, routeId, "2");
      const sender = createRecordingSender();
      const gate = Promise.withResolvers<void>();
      const waiting = new DeliveryService(context.routes, context.deliveries, {
        async sendPostUrl(channelId, postUrl, sendKey) {
          await gate.promise;
          return await sender.sendPostUrl(channelId, postUrl, sendKey);
        },
      });
      const drained = waiting.drain();

      await new DeliveryService(context.routes, context.deliveries, sender).drain();
      gate.resolve();
      await drained;

      expect(sender.sent).toEqual(["c:https://x.com/example/status/2", ...SENT_ONCE]);
      expect(states(context)).toEqual({ "1": "sent", "2": "sent" });
    });
  });
});

describe("送信中のまま残った行の回収", () => {
  afterEach(() => setSystemTime());

  test("更新が途絶えた行だけを送り直す", async () => {
    await withRoute(async (context, routeId, targetId) => {
      setSystemTime(NOW);
      claim(context, targetId, routeId, "1");
      const sender = createRecordingSender();
      const service = new DeliveryService(context.routes, context.deliveries, sender);

      setSystemTime(after(2 * 60_000));
      await service.drain();
      expect(sender.sent).toEqual([]);

      setSystemTime(after(2 * 60_000 + 1));
      await service.drain();
      expect(sender.sent).toEqual(SENT_ONCE);
      expect(states(context)).toEqual({ "1": "sent" });
    });
  });
});

describe("遅れて届いた送信の結果", () => {
  test("前の回の失敗は次の回の状態を変えず、前の回の成功は送信済みにする", async () => {
    await withRoute(async (context, routeId, targetId) => {
      const first = claim(context, targetId, routeId, "1", "2026-09-05T00:00:00.000Z");
      context.deliveries.recoverAbandoned(
        "2026-09-05T00:05:00.000Z",
        "2026-09-05T00:05:00.000Z",
        [],
      );
      const second = context.deliveries.claimQueued(first, "2026-09-05T00:05:01.000Z")!;
      const finishedAt = "2026-09-05T00:05:02.000Z";

      context.deliveries.recordAttempt(first, { status: "failed", error: "late", finishedAt });
      expect(states(context)).toEqual({ "1": "sending" });

      context.deliveries.recordAttempt(first, { status: "sent", messageId: "first", finishedAt });
      context.deliveries.recordAttempt(second, { status: "failed", error: "late", finishedAt });
      expect(context.deliveries.listQueueByPostIds(["1"])).toMatchObject([
        { state: "sent", discordMessageId: "first", lastError: null },
      ]);
    });
  });

  test("投稿先を消して番号が使い回された行には、結果も送信履歴も付けない", async () => {
    await withRoute(async (context, routeId, targetId) => {
      const removed = claim(context, targetId, routeId, "1", "2026-09-05T00:00:00.000Z");
      context.routes.remove(targetId, "c");
      const reused = context.routes.add({ targetId, guildId: "g", channelId: "other" }).route.id;
      const current = claim(context, targetId, reused, "1", "2026-09-05T00:00:01.000Z");
      expect({ id: current.id, routeId: current.routeId }).toEqual({
        id: removed.id,
        routeId: removed.routeId,
      });

      context.deliveries.recordAttempt(removed, {
        status: "sent",
        messageId: "removed",
        finishedAt: "2026-09-05T00:00:02.000Z",
      });

      expect(states(context)).toEqual({ "1": "sending" });
      expect(claimStates(context)).toEqual(["pending"]);
      expect(context.deliveries.listRecent(10)).toEqual([]);
    });
  });
});

async function withRoute(
  run: (context: TestContext, routeId: number, targetId: number) => Promise<void>,
): Promise<void> {
  const context = createTestContext();
  try {
    const targetId = addTarget(context, { handle: "example" });
    const { route } = context.routes.add({ targetId, guildId: "g", channelId: "c" });
    await run(context, route.id, targetId);
  } finally {
    context.db.close();
  }
}

function enqueue(
  context: TestContext,
  targetId: number,
  routeId: number,
  postId: string,
  queuedAt = NOW.toISOString(),
): void {
  enqueueDelivery(context, {
    targetId,
    routeId,
    postId,
    postUrl: `https://x.com/example/status/${postId}`,
    kindsJson: '["posts"]',
    postCreatedAt: "2026-09-05T00:00:00.000Z",
    source: "internal_graphql",
    sourceRecordId: Number(postId),
    queuedAt,
  });
}

function deliverPost(service: DeliveryService, targetId: number, postId: string) {
  return service.deliver({
    targetId,
    postId,
    postUrl: postId,
    createdAt: NOW.toISOString(),
    source: "webpush",
    sourceRecordId: Number(postId),
    kinds: ["posts"],
    mediaTypes: [],
  });
}

interface RunningSend {
  context: TestContext;
  routeId: number;
  targetId: number;
  service: DeliveryService;
  stop: AbortController;
  running: Promise<void>;
  /** 解くと、止めている送信が成功する。 */
  gate: PromiseWithResolvers<void>;
}

/** 定期再送が次の周回を待つ間に投入した投稿の送信を、途中で止めた状態を作る。 */
async function withRunningSend(run: (send: RunningSend) => Promise<void>): Promise<void> {
  await withRoute(async (context, routeId, targetId) => {
    setRouteCreatedAt(context, targetId, "2026-09-01T00:00:00Z");
    const gate = Promise.withResolvers<void>();
    const service = new DeliveryService(context.routes, context.deliveries, {
      async sendPostUrl() {
        await gate.promise;
        return { messageId: "m", embedLinks: null };
      },
    });
    const stop = new AbortController();
    const running = service.run(stop.signal);
    try {
      await flushPromises();
      await deliverPost(service, targetId, "1");
      expect(context.deliveries.queueState(routeId, "1")).toBe("sending");
      await run({ context, routeId, targetId, service, stop, running, gate });
    } finally {
      stop.abort();
      gate.resolve();
      await running;
    }
  });
}

/** 投入した行を、結果を保存しないまま送信中にする。 */
function claim(
  context: TestContext,
  targetId: number,
  routeId: number,
  postId: string,
  at = NOW.toISOString(),
): QueuedDelivery {
  enqueue(context, targetId, routeId, postId, at);
  const key = context.deliveries.listQueueByPostIds([postId])[0]!;
  return context.deliveries.claimQueued(key, at)!;
}

/** 結果の保存を、送信履歴へ書いた後で `times` 回だけ失敗させる。 */
function failSaving(context: TestContext, times: number): () => void {
  const record = context.deliveries.record.bind(context.deliveries);
  let remaining = times;
  context.deliveries.record = (input) => {
    const saved = record(input);
    if (remaining > 0) {
      remaining -= 1;
      throw new Error("database is locked");
    }
    return saved;
  };
  return () => {
    remaining = 0;
  };
}

function after(ms: number): Date {
  return new Date(NOW.getTime() + ms);
}

function states(context: TestContext): Record<string, string> {
  const rows = context.db.query("SELECT post_id, state FROM delivery_queue ORDER BY id").all();
  return Object.fromEntries(
    (rows as Array<{ post_id: string; state: string }>).map((row) => [row.post_id, row.state]),
  );
}

function claimStates(context: TestContext): string[] {
  const rows = context.db.query("SELECT state FROM delivery_claims ORDER BY id").all();
  return (rows as Array<{ state: string }>).map((row) => row.state);
}
