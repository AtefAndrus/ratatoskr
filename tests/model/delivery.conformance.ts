import { afterAll, expect, jest, spyOn, test } from "bun:test";

import {
  DeliveryRepository,
  type DeliveryOutcome,
  type QueuedDelivery,
  type QueueKey,
} from "../../src/db/repositories/deliveries";
import { DeliveryService, type SentPost } from "../../src/services/deliveryService";
import { addTarget, createTestContext, type TestContext } from "../helpers/database";
import { loadPaths, type Transition } from "./transitions";

/**
 * formal/Delivery.tla のすべての遷移を、実際の DeliveryService と SQLite の表で 1 つずつ起こし、
 * 起こした後の行がモデルの次の状態と一致することを確認する。scripts/model-check.sh が起動する。
 * モデルの 1 つの動作が、コードの 1 つのトランザクションに当たるよう、プロセスごとの保存の成否と周回の段を切り替える。
 * 各状態では、モデルが許さない投入、取得、回収もコードに試させ、行が変わらないことを確認する。
 */

const NOW = Date.parse("2026-09-05T00:00:00.000Z");
const POST_ID = "1";
/** src/services/deliveryService.ts の SENDING_STALE_MS と SENDING_HEARTBEAT_MS に合わせる。 */
const STALE_MS = 2 * 60_000;
const HEARTBEAT_MS = 30_000;

type State = [
  row: string,
  token: number,
  stale: boolean,
  up: boolean[],
  owner: number[],
  phase: string[],
  accepted: number[],
  excused: number[],
  faults: number,
];

interface Attempt {
  process: SimulatedProcess;
  delivery: QueuedDelivery;
  settle: PromiseWithResolvers<SentPost>;
  drained: Promise<void>;
}

/** 保存の成否を動作ごとに選べ、停止した後は何もできない、1 つのプロセスから見た DB。 */
class ControlledDeliveries extends DeliveryRepository {
  crashed = false;
  touchable = false;
  savable: QueuedDelivery | null = null;
  stage: "recover" | "claim" | null = null;
  readonly claimed: QueuedDelivery[] = [];

  override recoverAbandoned(...args: Parameters<DeliveryRepository["recoverAbandoned"]>): void {
    if (this.stage === "recover") super.recoverAbandoned(...args);
  }

  override listReadyKeys(): QueueKey[] {
    return this.stage === "claim" ? super.listReadyKeys() : [];
  }

  override claimQueued(key: QueueKey, attemptedAt: string): QueuedDelivery | null {
    const delivery = super.claimQueued(key, attemptedAt);
    if (delivery !== null) this.claimed.push(delivery);
    return delivery;
  }

  override touchSending(delivery: QueuedDelivery, touchedAt: string): void {
    if (this.crashed || !this.touchable) throw new Error("database is locked");
    super.touchSending(delivery, touchedAt);
  }

  override recordAttempt(delivery: QueuedDelivery, outcome: DeliveryOutcome): void {
    if (this.crashed || this.savable !== delivery) throw new Error("database is locked");
    super.recordAttempt(delivery, outcome);
  }
}

class SimulatedProcess {
  readonly deliveries: ControlledDeliveries;
  readonly service: DeliveryService;
  readonly requests: PromiseWithResolvers<SentPost>[] = [];
  private unanswered = 0;

  constructor(context: TestContext, onSend: () => void) {
    this.deliveries = new ControlledDeliveries(context.db);
    this.service = new DeliveryService(context.routes, this.deliveries, {
      sendPostUrl: async () => {
        onSend();
        const request = Promise.withResolvers<SentPost>();
        this.requests.push(request);
        this.unanswered += 1;
        return await request.promise.finally(() => {
          this.unanswered -= 1;
        });
      },
    });
  }

  get sending(): boolean {
    return this.unanswered > 0;
  }

  drain(stage: "recover" | "claim"): Promise<void> {
    this.deliveries.stage = stage;
    const drained = this.service.drain();
    this.deliveries.stage = null;
    return drained;
  }
}

const FORBIDDABLE_ACTIONS = ["Enqueue", "Claim", "Recover"] as const;
type ForbiddableAction = (typeof FORBIDDABLE_ACTIONS)[number];

class World {
  private readonly processes: SimulatedProcess[];
  private readonly attempts: Attempt[] = [];
  private sends = 0;
  private readonly targetId: number;
  private readonly routeId: number;

  constructor(
    private readonly context: TestContext,
    processCount: number,
  ) {
    this.targetId = addTarget(this.context);
    this.routeId = this.context.routes.add({
      targetId: this.targetId,
      guildId: "g",
      channelId: "c",
    }).route.id;
    this.processes = Array.from({ length: processCount }, () => this.startProcess());
  }

  /** スキーマの用意は道筋ごとに繰り返すと遅いので、DB は使い回し、投稿先ごと消して空に戻す。 */
  close(): void {
    jest.clearAllTimers();
    this.context.db.exec("DELETE FROM watch_targets");
  }

  async perform(action: string, argument: number): Promise<void> {
    const process = this.processes[argument - 1]!;
    const attempt = this.attempts[argument - 1]!;
    switch (action) {
      case "Enqueue":
        this.enqueue(process);
        return;
      case "Claim":
        this.claim(process);
        return;
      case "Accept":
        // Discord が受理しただけでは、コードから見えるものは変わらない。
        return;
      case "Succeed":
        await this.respond(attempt, true, () => attempt.settle.resolve(sentPost(argument)));
        return;
      case "SucceedUnsaved":
        await this.respond(attempt, false, () => attempt.settle.resolve(sentPost(argument)));
        return;
      case "Fail":
        await this.respond(attempt, true, () => attempt.settle.reject(new Error("no response")));
        return;
      case "FailUnsaved":
        await this.respond(attempt, false, () => attempt.settle.reject(new Error("no response")));
        return;
      case "Resave":
        attempt.process.deliveries.savable = attempt.delivery;
        attempt.process.service.saveUnsavedOutcomes();
        attempt.process.deliveries.savable = null;
        return;
      case "Lapse":
        jest.advanceTimersByTime(STALE_MS + 1);
        return;
      case "Beat":
        this.withHeartbeat(process, HEARTBEAT_MS);
        return;
      case "Wait":
        this.withHeartbeat(process, 5 * STALE_MS);
        return;
      case "Recover":
        await process.drain("recover");
        return;
      case "Crash":
        process.deliveries.crashed = true;
        return;
      case "Restart":
        this.processes[argument - 1] = this.startProcess();
        return;
      default:
        throw new Error(`モデルの動作に対応する操作がありません: ${action}`);
    }
  }

  /** モデルが許さない動作を試す。コードの守りが正しければ、行は変わらない。 */
  async attemptForbidden(action: ForbiddableAction, argument: number): Promise<void> {
    const process = this.processes[argument - 1]!;
    if (action === "Enqueue") this.enqueue(process);
    else if (process.sending) void process.drain(action === "Claim" ? "claim" : "recover");
    else await Promise.race([process.drain(action === "Claim" ? "claim" : "recover"), settled()]);
    if (action === "Claim") this.claimDirectly(process);
  }

  /** 更新が途絶えてから、回収の境目の直前まで進める。 */
  ageToStaleBoundary(): void {
    const row = this.context.db
      .query("SELECT updated_at AS updatedAt FROM delivery_queue")
      .get() as {
      updatedAt: string;
    };
    jest.advanceTimersByTime(Date.parse(row.updatedAt) + STALE_MS - Date.now());
  }

  /** モデルの変数のうち、DB から読めるものと、始めた送信の数。 */
  observe(): {
    row: string;
    token: number;
    stale: boolean;
    claim: string | null;
    sends: number;
  } {
    const row = this.context.db
      .query(
        "SELECT state, sending_started_at AS startedAt, updated_at AS updatedAt FROM delivery_queue",
      )
      .get() as { state: string; startedAt: string | null; updatedAt: string } | null;
    const claim = this.context.db.query("SELECT state FROM delivery_claims").get() as {
      state: string;
    } | null;
    const token = this.attempts.findIndex(
      ({ delivery }) => delivery.attemptedAt === row?.startedAt,
    );
    return {
      row: row?.state ?? "none",
      token: token + 1,
      stale: row?.state === "sending" && Date.parse(row.updatedAt) < Date.now() - STALE_MS,
      claim: claim?.state ?? null,
      sends: this.sends,
    };
  }

  private startProcess(): SimulatedProcess {
    return new SimulatedProcess(this.context, () => {
      this.sends += 1;
    });
  }

  private enqueue(process: SimulatedProcess): void {
    const queuedAt = new Date().toISOString();
    process.deliveries.enqueueBatch(
      [
        {
          targetId: this.targetId,
          routeId: this.routeId,
          postId: POST_ID,
          postUrl: `https://x.com/example/status/${POST_ID}`,
          kindsJson: '["posts"]',
          postCreatedAt: queuedAt,
          source: "webpush",
          sourceRecordId: 1,
          queuedAt,
        },
      ],
      () => undefined,
    );
  }

  private claim(process: SimulatedProcess): void {
    // 時計を進めずに取得すると、取得のときに更新の時刻を新しくし忘れた行も、古くなっていないように見える。
    jest.advanceTimersByTime(STALE_MS + 1);
    const drained = process.drain("claim");
    const delivery = process.deliveries.claimed.at(-1);
    const settle = process.requests.at(-1);
    if (delivery === undefined || settle === undefined) throw new Error("送信が始まりませんでした");
    this.attempts.push({ process, delivery, settle, drained });
  }

  /**
   * 送る行の一覧を読んだ後にほかのプロセスが行を進めると、周回は送れない行のキーも `claimQueued` に渡す。
   * 一覧の条件が無くても取得を拒むことを、キーを直接渡して確認する。
   */
  private claimDirectly(process: SimulatedProcess): void {
    const row = this.context.db
      .query(
        "SELECT id, route_id AS routeId, post_id AS postId, created_at AS queuedAt FROM delivery_queue WHERE state NOT IN ('pending', 'failed')",
      )
      .get() as QueueKey | null;
    if (row === null) return;
    expect(process.deliveries.claimQueued(row, new Date().toISOString())).toBeNull();
  }

  private async respond(attempt: Attempt, saved: boolean, settle: () => void): Promise<void> {
    attempt.process.deliveries.savable = saved ? attempt.delivery : null;
    settle();
    await attempt.drained;
    attempt.process.deliveries.savable = null;
  }

  private withHeartbeat(process: SimulatedProcess, elapsedMs: number): void {
    process.deliveries.touchable = true;
    jest.advanceTimersByTime(elapsedMs);
    process.deliveries.touchable = false;
  }
}

/** 誤って始まった送信は応答を待ち続けるので、周回の終わりをいつまでも待たずに行を調べる。 */
async function settled(): Promise<void> {
  for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
}

function sentPost(attempt: number): SentPost {
  return { messageId: `message-${attempt}`, embedLinks: null };
}

function expected(key: string): ReturnType<World["observe"]> {
  const [row, token, stale, , , phase] = JSON.parse(key) as State;
  return {
    row,
    token,
    stale,
    claim: row === "none" ? null : row === "sent" ? "sent" : "pending",
    sends: phase.filter((value) => value !== "unused").length,
  };
}

/** モデルがその状態で許さない動作。止まっているプロセスは何もしないので除く。 */
function forbiddenActions(
  key: string,
  outgoing: ReadonlyMap<string, readonly Transition[]>,
): Array<[ForbiddableAction, number]> {
  const allowed = new Set(
    (outgoing.get(key) ?? []).map(({ action, argument }) => `${action}(${argument})`),
  );
  const [, , , up] = JSON.parse(key) as State;
  return up.flatMap((running, index) =>
    running
      ? FORBIDDABLE_ACTIONS.filter((action) => !allowed.has(`${action}(${index + 1})`)).map(
          (action): [ForbiddableAction, number] => [action, index + 1],
        )
      : [],
  );
}

/** 照合の途中で持ち回る、確認し終えたもの。同じ確認を道筋ごとに繰り返すと遅い。 */
interface Progress {
  compared: Set<Transition>;
  probed: Set<string>;
  boundaries: number;
}

async function replay(
  context: TestContext,
  path: readonly Transition[],
  outgoing: ReadonlyMap<string, readonly Transition[]>,
  progress: Progress,
): Promise<void> {
  jest.useFakeTimers({ now: NOW });
  const [, , , up] = JSON.parse(path[0]!.from) as State;
  const world = new World(context, up.length);
  const performed: string[] = [];
  const probe = async (key: string): Promise<void> => {
    for (const [action, argument] of forbiddenActions(key, outgoing)) {
      performed.push(`!${action}(${argument})`);
      await world.attemptForbidden(action, argument);
      expect(world.observe()).toEqual(expected(key));
      performed.pop();
    }
  };
  try {
    for (const transition of path) {
      const { action, argument, to } = transition;
      performed.push(`${action}(${argument})`);
      await world.perform(action, argument);
      if (progress.compared.has(transition)) continue;
      progress.compared.add(transition);
      expect(world.observe()).toEqual(expected(to));
      if (progress.probed.has(to)) continue;
      progress.probed.add(to);
      await probe(to);
    }
    const last = path.at(-1)!.to;
    const { row, stale } = expected(last);
    if (row !== "sending" || stale) return;
    performed.push("回収の境目の直前");
    world.ageToStaleBoundary();
    await probe(last);
    progress.boundaries += 1;
  } catch (error) {
    throw new Error(`モデルと一致しません: ${performed.join(" ")}`, { cause: error });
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

test("送信キューのモデルのすべての遷移が、実際のコードでも同じ結果になる", async () => {
  const { transitions, paths } = await loadPaths();
  const outgoing = Map.groupBy(transitions, (transition) => transition.from);
  const progress: Progress = { compared: new Set(), probed: new Set(), boundaries: 0 };
  const context = createTestContext();
  for (const path of paths) await replay(context, path, outgoing, progress);
  context.db.close();
  expect(progress.boundaries).toBeGreaterThan(0);
}, 300_000);
