import { afterAll, expect, jest, spyOn, test } from "bun:test";

import { BacklogRepository } from "../../src/db/repositories/backlog";
import type { TargetRecord } from "../../src/db/repositories/targets";
import { InternalPollCollector } from "../../src/pipeline/internalPollCollector";
import { DeliveryService } from "../../src/services/deliveryService";
import type { InternalTimelineFetchResult } from "../../src/x/internalGraphql";
import {
  addReceiver,
  addTarget,
  createRecordingSender,
  createTestContext,
  postIdAt,
  setRouteCreatedAt,
  type TestContext,
} from "../helpers/database";
import { timelinePost, timelineResult } from "../helpers/timeline";
import { loadPaths, type Transition } from "./transitions";

/**
 * formal/Backlog.tla のすべての遷移を、実際の InternalPollCollector と SQLite の表で 1 つずつ起こし、
 * 起こした後の状態がモデルの次の状態と一致することを確認する。scripts/model-check.sh が起動する。
 * X の応答はモデルと同じく、要求した時点の投稿から PAGE_SIZE 件を返す。
 * 時計は動作ごとに少し進め、時刻を、その時刻までの投稿の数に読み替えてモデルと比べる。
 */

const NOW = Date.parse("2026-09-05T00:00:00.000Z");
/** formal/Backlog.cfg の PageSize に合わせる。 */
const PAGE_SIZE = 4;
const LEASE_MS = 60_000;
const USER_ID = "42";

type Request = [kind: "idle" | "latest" | "older", at: number, cursor: number, notBefore: number];
type State = [
  posted: number,
  queued: number[],
  up: boolean,
  crashes: number,
  startup: "none" | "awaiting" | "done",
  covered: number,
  saved: number,
  state: "none" | "pending" | "complete",
  cursor: number,
  notBefore: number,
  lease: number,
  backfill: boolean[],
  request: Request[],
];

interface PendingRequest {
  cursor: string | undefined;
  fetchedAt: string;
  posted: number;
  response: PromiseWithResolvers<InternalTimelineFetchResult>;
}

class SimulatedReceiver {
  request: PendingRequest | null = null;
  polled: Promise<unknown> = Promise.resolve();
  readonly collector: InternalPollCollector;
  /** 次の応答で、送信キューへの投入を COMMIT で失敗させる。 */
  failsToSave = false;

  constructor(
    context: TestContext,
    backlog: BacklogRepository,
    receiverId: number,
    posted: () => number,
  ) {
    const { deliveries } = context;
    const failingDeliveries = Object.assign(Object.create(deliveries) as typeof deliveries, {
      enqueueBatch: (...[inputs, afterEnqueue]: Parameters<typeof deliveries.enqueueBatch>) =>
        deliveries.enqueueBatch(inputs, (keys) => {
          afterEnqueue(keys);
          if (this.failsToSave) context.db.run("INSERT INTO unresolved VALUES (0)");
        }),
    });
    this.collector = new InternalPollCollector({
      receiverId,
      receiverLabel: String(receiverId),
      client: {
        fetchUserTweetsAndReplies: async (_target, cursor) => {
          const response = Promise.withResolvers<InternalTimelineFetchResult>();
          this.request = {
            cursor,
            fetchedAt: new Date().toISOString(),
            posted: posted(),
            response,
          };
          return await response.promise;
        },
      },
      targets: context.targets,
      observations: context.observations,
      backlog,
      delivery: new DeliveryService(context.routes, failingDeliveries, createRecordingSender()),
      selectTargets: (targets) => targets,
    });
  }
}

class World {
  private readonly receiverIds: number[];
  private readonly target: TargetRecord;
  private readonly postedAt: number[] = [];
  private backlog!: BacklogRepository;
  private receivers: SimulatedReceiver[] = [];
  private up = false;

  constructor(
    private readonly context: TestContext,
    receiverCount: number,
    private readonly noCursor: number,
  ) {
    this.receiverIds = Array.from({ length: receiverCount }, (_, index) =>
      addReceiver(context, `receiver-${index + 1}`),
    );
    this.target = registerTarget(context);
    context.routes.add({ targetId: this.target.id, guildId: "g", channelId: "c" });
    setRouteCreatedAt(context, this.target.id, new Date(NOW - 1).toISOString());
    this.start();
  }

  /** スキーマの用意は道筋ごとに繰り返すと遅いので、DB は使い回し、行だけを消して空に戻す。 */
  close(): void {
    jest.clearAllTimers();
    this.context.db.exec("DELETE FROM watch_targets; DELETE FROM receivers");
  }

  async perform(action: string, argument: number): Promise<void> {
    jest.advanceTimersByTime(1);
    const receiver = this.receivers[argument - 1]!;
    switch (action) {
      case "Post":
        this.postedAt.push(Date.now());
        jest.advanceTimersByTime(1);
        return;
      case "Poll":
        receiver.polled = receiver.collector["pollScheduledTarget"](
          this.target,
          new AbortController().signal,
        );
        return;
      case "Succeed":
        await this.respond(receiver, this.page(receiver.request!));
        return;
      case "Fail":
        await this.respond(
          receiver,
          timelineResult({
            fetchedAt: receiver.request!.fetchedAt,
            completedAt: new Date().toISOString(),
            responseStatus: 500,
            error: "HTTP 500",
          }),
        );
        return;
      case "FailSaving":
        receiver.failsToSave = true;
        await expect(this.respond(receiver, this.page(receiver.request!))).rejects.toThrow(
          "FOREIGN KEY constraint failed",
        );
        receiver.failsToSave = false;
        return;
      case "ExpireLease":
        jest.advanceTimersByTime(LEASE_MS);
        return;
      case "Crash":
        this.up = false;
        this.receivers = [];
        return;
      case "Restart":
        this.start();
        return;
      default:
        throw new Error(`モデルの動作に対応する操作がありません: ${action}`);
    }
  }

  observe(): Record<string, unknown> {
    const progress = this.context.backlog.get(this.target.id);
    const coverage = this.backlog["coverage"].get(this.target.id);
    const leased =
      typeof progress?.leaseUntil === "string" && Date.parse(progress.leaseUntil) > Date.now();
    const queued = this.context.db
      .query("SELECT post_id AS postId FROM delivery_queue ORDER BY length(post_id), post_id")
      .all() as Array<{ postId: string }>;
    return {
      queued: queued.map(({ postId }) => this.postedAt.findIndex((at) => idOf(at) === postId) + 1),
      startup: this.up ? startupOf(coverage?.phase) : "none",
      covered: this.up ? this.countUntil(coverage?.until ?? null) : 0,
      saved: this.countUntil(progress?.coveredUntil ?? null),
      state: progress?.state ?? "none",
      cursor: Number(progress?.nextCursor ?? this.noCursor),
      notBefore: this.countUntil(progress?.notBefore ?? null),
      lease: leased ? this.receiverIds.indexOf(progress.leaseReceiverId!) + 1 : 0,
      backfill: this.receiverIds.map(
        (_, index) => this.receivers[index]?.collector["backfillNext"].has(this.target.id) ?? false,
      ),
      request: this.receiverIds.map((_, index) => {
        const request = this.receivers[index]?.request ?? null;
        if (request === null) return ["idle", 0, 0];
        return request.cursor === undefined
          ? ["latest", request.posted, 0]
          : ["older", request.posted, Number(request.cursor)];
      }),
    };
  }

  private start(): void {
    this.up = true;
    this.backlog = new BacklogRepository(this.context.db);
    this.receivers = this.receiverIds.map(
      (id) => new SimulatedReceiver(this.context, this.backlog, id, () => this.postedAt.length),
    );
  }

  private async respond(
    receiver: SimulatedReceiver,
    result: InternalTimelineFetchResult,
  ): Promise<void> {
    const { cursor, response } = receiver.request!;
    response.resolve({ ...result, variables: cursor === undefined ? {} : { cursor } });
    receiver.request = null;
    await receiver.polled;
  }

  /** カーソルは、その番号より古い投稿を指す。投稿の無いページは、同じ位置のカーソルを返す。 */
  private page({ cursor, fetchedAt, posted }: PendingRequest): InternalTimelineFetchResult {
    const before = cursor === undefined ? posted + 1 : Number(cursor);
    const numbers = Array.from({ length: PAGE_SIZE }, (_, index) => before - 1 - index).filter(
      (number) => number >= 1,
    );
    const ids = numbers.map((number) => idOf(this.postedAt[number - 1]!));
    return timelineResult({
      fetchedAt,
      completedAt: new Date().toISOString(),
      posts: numbers.map((number, index) => ({
        ...timelinePost({ postId: ids[index]! }),
        createdAt: new Date(this.postedAt[number - 1]!).toISOString(),
      })),
      regularPostIds: ids,
      unpinnedPostIds: ids,
      bottomCursor: String(numbers.at(-1) ?? before),
    });
  }

  private countUntil(time: string | null): number {
    if (time === null) return 0;
    return this.postedAt.filter((at) => at <= Date.parse(time)).length;
  }
}

function registerTarget(context: TestContext): TargetRecord {
  return context.targets.getById(addTarget(context, { userId: USER_ID, handle: "example" }))!;
}

function idOf(postedAt: number): string {
  return postIdAt(new Date(postedAt).toISOString());
}

function startupOf(phase: "awaiting_latest" | "running" | undefined): string {
  if (phase === undefined) return "none";
  return phase === "running" ? "done" : "awaiting";
}

function expected(key: string): ReturnType<World["observe"]> {
  const [
    ,
    queued,
    ,
    ,
    startup,
    covered,
    saved,
    state,
    cursor,
    notBefore,
    lease,
    backfill,
    request,
  ] = JSON.parse(key) as State;
  return {
    queued: queued.toSorted((a, b) => a - b),
    startup,
    covered,
    saved,
    state,
    cursor,
    notBefore,
    lease,
    backfill,
    request: request.map((value) => value.slice(0, 3)),
  };
}

async function replay(
  context: TestContext,
  path: readonly Transition[],
  compared: Set<Transition>,
): Promise<void> {
  jest.useFakeTimers({ now: NOW });
  const [, , , , , , , , noCursor, , , backfill] = JSON.parse(path[0]!.from) as State;
  const world = new World(context, backfill.length, noCursor);
  const performed: string[] = [];
  try {
    for (const transition of path) {
      const { action, argument, to } = transition;
      performed.push(`${action}(${argument})`);
      try {
        await world.perform(action, argument);
        if (compared.has(transition)) continue;
        compared.add(transition);
        expect(world.observe()).toEqual(expected(to));
      } catch (error) {
        throw new Error(`モデルと一致しません: ${performed.join(" ")}`, { cause: error });
      }
    }
  } finally {
    world.close();
    jest.useRealTimers();
  }
}

const silenced = (["info", "warn", "error"] as const).map((level) =>
  spyOn(console, level).mockImplementation(() => undefined),
);
afterAll(() => {
  for (const spy of silenced) spy.mockRestore();
});

test("補完のモデルのすべての遷移が、実際のコードでも同じ結果になる", async () => {
  // 通過済みの遷移を挟まないと道筋が増え、初期状態からの再生を繰り返す分だけ遅くなる。
  const { paths } = await loadPaths(4);
  const context = createTestContext();
  // 遅延した外部キーの違反は、行を足したときではなく COMMIT で失敗する。
  context.db.run(
    "CREATE TABLE unresolved (id INTEGER REFERENCES receivers(id) DEFERRABLE INITIALLY DEFERRED)",
  );
  const compared = new Set<Transition>();
  for (const path of paths) await replay(context, path, compared);
  context.db.close();
}, 300_000);
