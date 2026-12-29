import { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";

import type { ReceiverRecord } from "../src/db/repositories/receivers";
import type { NewTarget } from "../src/db/repositories/targets";
import { applyMigrations } from "../src/db/schema";
import { InternalPollCollector } from "../src/pipeline/internalPollCollector";
import { DeliveryService } from "../src/services/deliveryService";
import { ReceiverSupervisor } from "../src/services/receiverSupervisor";
import { WatchService } from "../src/services/watchService";
import { AdaptivePollScheduler } from "../src/x/adaptivePollScheduler";
import { InternalGraphqlConfigurationProvider } from "../src/x/internalGraphqlConfiguration";
import {
  configureTargetNotifications,
  TargetUserMismatchError,
} from "../src/x/targetNotifications";
import {
  addReceiver,
  addTarget,
  createRecordingSender,
  createTestContext,
  enqueueDelivery,
  type TestContext,
} from "./helpers/database";
import { timelinePost, timelineResult } from "./helpers/timeline";
import { userResponse } from "./helpers/xUser";

const FORMER = { userId: "1", handle: "shared", displayName: "前の持ち主" };
const CURRENT = { userId: "2", handle: "shared", displayName: "今の持ち主" };

describe("ユーザー名の一意の制約を外す移行", () => {
  test("参照する表の行をすべて残し、外部キーを有効に戻す", () => {
    const db = databaseBeforeMigration();
    try {
      const before = dump(db);
      expect(Object.values(before.rows).every((rows) => rows.length > 0)).toBe(true);

      applyMigrations(db, 9);

      expect(dump(db)).toEqual(before);
      expect(version(db)).toBe(9);
      expect(db.query("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
      expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(() =>
        db
          .query("INSERT INTO routes (target_id, guild_id, channel_id) VALUES (99, 'g', 'c')")
          .run(),
      ).toThrow("FOREIGN KEY");
      const targets = createTestContext(db).targets;
      expect(targets.upsert(CURRENT).id).not.toBe(targets.getByUserId(FORMER.userId)!.id);
    } finally {
      db.close();
    }
  });

  test("途中で失敗したら、行もバージョンも移行の前に戻し、外部キーを有効に戻す", () => {
    const db = databaseBeforeMigration();
    try {
      const before = dump(db);
      const exec = db.exec.bind(db);
      db.exec = (sql: string) => {
        if (sql.includes("RENAME TO watch_targets;"))
          exec("DROP TABLE watch_targets; SELECT broken");
        return exec(sql);
      };

      expect(() => applyMigrations(db)).toThrow("broken");

      expect(dump(db)).toEqual(before);
      expect(version(db)).toBe(8);
      expect(db.query("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
    } finally {
      db.close();
    }
  });

  test("続けて移行する途中で失敗したら、済んだ移行までのバージョンを残す", () => {
    const db = new Database(":memory:", { strict: true });
    try {
      const exec = db.exec.bind(db);
      db.exec = (sql: string) => {
        if (sql.includes("RENAME TO watch_targets;")) throw new Error("broken");
        return exec(sql);
      };

      expect(() => applyMigrations(db)).toThrow("broken");

      expect(version(db)).toBe(8);
    } finally {
      db.close();
    }
  });
});

describe("前の持ち主が監視対象に残っているユーザー名の /watch", () => {
  test("今の持ち主を登録しても、前の持ち主の行と投稿先は変わらない", async () => {
    await withService(async ({ context, service }) => {
      const former = addTarget(context, FORMER);
      context.routes.add({ targetId: former, guildId: "g", channelId: "c", mediaFilter: "photo" });
      const before = { target: context.targets.getById(former), routes: context.routes.listAll() };

      const added = await service.add({ handle: "shared", guildId: "g", channelId: "c" });

      expect(added).toMatchObject({ created: true, target: { ...CURRENT, enabled: true } });
      expect(context.targets.getById(former)).toEqual(before.target);
      expect(context.routes.listAll().filter((route) => route.targetId === former)).toEqual(
        before.routes,
      );
    });
  });

  test("手で入力したユーザー名では、どのチャンネルでも外さず、候補では選んだ方だけを外す", async () => {
    await withService(async ({ context, service }) => {
      const former = addTarget(context, FORMER);
      const current = addTarget(context, CURRENT);
      context.routes.add({ targetId: former, guildId: "g", channelId: "c" });
      context.routes.add({ targetId: former, guildId: "g", channelId: "former-only" });
      context.routes.add({ targetId: current, guildId: "g", channelId: "c" });
      expect(service.suggestTargets("g", "@Shared")).toEqual([
        { ...FORMER, sharesHandle: true },
        { ...CURRENT, sharesHandle: true },
      ]);

      for (const channelId of ["c", "former-only"]) {
        for (const handle of ["shared", "@shared (今の持ち主)"]) {
          expect(() => service.remove({ handle, channelId })).toThrow("候補から選んでください");
        }
      }
      expect(context.routes.listAll()).toHaveLength(3);

      expect(service.remove({ handle: "user:2", channelId: "c" })).toMatchObject({
        removed: true,
        ...CURRENT,
      });
      expect(service.remove({ handle: "@shared [2] (今の持ち主)", channelId: "c" })).toEqual({
        removed: false,
        targetDisabled: false,
      });
      expect(service.remove({ handle: "@shared [1] (前の持ち主)", channelId: "c" })).toMatchObject({
        removed: true,
        ...FORMER,
      });
    });
  });

  test("候補から選んだ追加は、選んだ監視対象のユーザー ID を X 側の設定に渡す", async () => {
    await withService(async ({ context, service, requests }) => {
      addTarget(context, FORMER);

      await service.add({ handle: "shared", guildId: "g", channelId: "c" });
      await service.add({ handle: "user:1", guildId: "g", channelId: "c" });

      expect(requests).toEqual([
        { handle: "shared", expectedUserId: undefined },
        { handle: "shared", expectedUserId: "1" },
      ]);
      await expect(service.add({ handle: "user:9", guildId: "g", channelId: "c" })).rejects.toThrow(
        "選んだ監視対象が見つかりません",
      );
    });
  });

  test("前に表示された候補の名前と表示名が違えば外さず、同じなら外す", async () => {
    await withService(async ({ context, service }) => {
      addTarget(context, { ...FORMER, handle: "renamed" });
      const current = addTarget(context, CURRENT);
      context.routes.add({ targetId: current, guildId: "g", channelId: "c" });

      expect(() => service.remove({ handle: "@shared (前の持ち主)", channelId: "c" })).toThrow(
        "候補から選んでください",
      );
      expect(service.remove({ handle: "@shared (今の持ち主)", channelId: "c" })).toMatchObject({
        removed: true,
        ...CURRENT,
      });
    });
  });

  test("応答に出すユーザー ID の URL を貼り戻せる", async () => {
    await withService(async ({ context, service, requests }) => {
      addTarget(context, FORMER);
      const url = "https://x.com/i/user/1";

      await service.add({ handle: url, guildId: "g", channelId: "c" });

      expect(requests).toEqual([{ handle: "shared", expectedUserId: "1" }]);
    });
  });

  test("ユーザー名を別のアカウントが使っていれば、ほかの受信アカウントで試さない", async () => {
    await withService(async ({ context, service, requests, failWith }) => {
      addReceiver(context, "b");
      failWith(new TargetUserMismatchError("別のアカウント"));

      await expect(service.add({ handle: "shared", guildId: "g", channelId: "c" })).rejects.toThrow(
        "X 側の設定に失敗しました: 別のアカウント",
      );
      expect(requests).toHaveLength(1);
    });
  });

  test("保存に失敗したら、何も残さず、ほかの受信アカウントでやり直さず、X 側の失敗と分けて知らせる", async () => {
    await withService(async ({ context, service, requests }) => {
      addReceiver(context, "b");
      const add = (mediaFilter: "all" | "photo") =>
        service.add({ handle: "shared", guildId: "g", channelId: "c", mediaFilter });
      context.routes.updateMediaFilter = () => {
        throw new Error("disk full");
      };

      await expect(add("photo")).rejects.toThrow(
        /^X 側の設定は済みましたが、監視対象と投稿先を保存できませんでした。.*disk full$/,
      );

      expect(requests).toHaveLength(1);
      expect(context.targets.listAll()).toEqual([]);
      expect(context.routes.listAll()).toEqual([]);
      expect(count(context.db, "receiver_targets")).toBe(0);
    });
  });
});

describe("X 側の設定でのユーザー ID の照合", () => {
  test("期待したユーザー ID と違えば、フォローも通知も変えない", async () => {
    const { outcome, methods } = await configure([userResponse(false)], "1");

    expect(outcome).toBeInstanceOf(TargetUserMismatchError);
    expect(outcome).toEqual(
      new Error(
        "@example は、別の X アカウントが使っています。監視対象のアカウント名が変わった可能性があります。",
      ),
    );
    expect(methods).toEqual(["GET"]);
  });

  test("変更の後の確認で別のアカウントが返ったら、設定できたとみなさない", async () => {
    const other = structuredClone(userResponse(true)) as {
      data: { user: { result: { rest_id: string } } };
    };
    other.data.user.result.rest_id = "43";

    const { outcome } = await configure([userResponse(false), {}, {}, other]);

    expect(outcome).toBeInstanceOf(TargetUserMismatchError);
    expect(String(outcome)).toContain("別の X アカウントが使っています");
  });

  test("行き渡らせる処理は、別のアカウントが返る間は記録せず、一致したら名前を更新して記録する", async () => {
    const context = createTestContext();
    const receiverId = addReceiver(context);
    const targetId = addTarget(context, { userId: "1", handle: "example" });
    const response = structuredClone(userResponse(true)) as {
      data: { user: { result: { rest_id: string } } };
    };
    const methods: string[] = [];
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
      url: unknown,
      init?: RequestInit,
    ) => {
      if (!String(url).includes("UserByScreenName")) throw new Error("予定に無い要求");
      methods.push(init?.method ?? "GET");
      return Response.json(response);
    }) as unknown as typeof fetch);
    const controller = new AbortController();
    const supervisor = new ReceiverSupervisor({
      ...context,
      delivery: null,
      internalGraphqlConfiguration: new InternalGraphqlConfigurationProvider(() => {}),
      internalPollEnabled: false,
    });
    const running = supervisor["runTargetReconcileLoop"](receiverId, { controller } as Parameters<
      (typeof supervisor)["runTargetReconcileLoop"]
    >[1]);
    try {
      await until(() => methods.length === 1);
      await Bun.sleep(5);
      expect(context.targets.listUnconfiguredForReceiver(receiverId)).toHaveLength(1);
      expect(context.targets.getById(targetId)).toMatchObject({ userId: "1", handle: "example" });

      response.data.user.result.rest_id = "1";
      supervisor.requestReconcile();
      await until(() => context.targets.listUnconfiguredForReceiver(receiverId).length === 0);
      expect(context.targets.getById(targetId)?.displayName).toBe("Example Account");
      expect(methods).toEqual(["GET", "GET", "GET"]);
    } finally {
      controller.abort();
      await running;
      fetchSpy.mockRestore();
      context.db.close();
    }
  });
});

describe("同じユーザー名の監視対象の定期の取得", () => {
  test("名前が重なったままでも両方を取得する", async () => {
    const { context, polled } = await pollBoth("shared");
    context.db.close();

    expect(polled.toSorted()).toEqual(["1", "2"]);
  });

  test("取得の間に保存された名前を、応答の古い名前で戻さない", async () => {
    const { context } = await pollBoth("shared", {
      onFetch: (targets) => targets.updateNames(1, { ...FORMER, handle: "renamed" }),
    });
    try {
      expect(context.targets.getByUserId("1")).toMatchObject({ ...FORMER, handle: "renamed" });
    } finally {
      context.db.close();
    }
  });

  test("応答のユーザー名が不正で保存できなくても、送信を止めない", async () => {
    const handlesAtDelivery: string[] = [];
    const { context } = await pollBoth("", {
      onDelivery: (handle) => handlesAtDelivery.push(handle),
    });
    context.db.close();

    expect(handlesAtDelivery).toEqual(["shared", "shared"]);
  });

  test("Discord への送信を待つ前に、応答にある本人の投稿からユーザー名を更新する", async () => {
    const handlesAtDelivery: string[] = [];
    const { context } = await pollBoth("Renamed", {
      onDelivery: (handle) => handlesAtDelivery.push(handle),
    });
    try {
      expect(handlesAtDelivery.toSorted()).toEqual(["renamed", "shared"]);
      expect(context.targets.listAll()).toMatchObject([
        { userId: "1", handle: "renamed", displayName: "新しい表示名" },
        CURRENT,
      ]);
    } finally {
      context.db.close();
    }
  });
});

/**
 * 前の持ち主の投稿者名を `formerHandle` にして、2 つの監視対象を 1 回ずつ取得する。
 */
async function pollBoth(
  formerHandle: string,
  hooks: {
    onFetch?: (targets: TestContext["targets"]) => void;
    onDelivery?: (handle: string) => void;
  } = {},
): Promise<{ context: TestContext; polled: string[] }> {
  const context = createTestContext();
  const receiverId = addReceiver(context);
  for (const owner of [FORMER, CURRENT]) addTarget(context, owner);
  const controller = new AbortController();
  const polled: string[] = [];
  const delivery = new DeliveryService(context.routes, context.deliveries, createRecordingSender());
  spyOn(delivery, "deliverBatch").mockImplementation(async ([post]) => {
    hooks.onDelivery?.(context.targets.getById(post!.targetId)!.handle);
    return { queued: 0, skipped: 0, filtered: 0 };
  });
  const collector = new InternalPollCollector({
    receiverId,
    receiverLabel: "receiver-a",
    client: {
      async fetchUserTweetsAndReplies({ userId }) {
        polled.push(userId);
        if (userId === "1") hooks.onFetch?.(context.targets);
        if (new Set(polled).size === 2 || polled.length > 4) controller.abort();
        return timelineResult({
          posts: [
            timelinePost({ postId: `9${userId}`, authorUserId: "9", authorHandle: "other" }),
            timelinePost({
              postId: userId,
              authorUserId: userId,
              authorHandle: userId === "1" ? formerHandle : "shared",
              authorDisplayName: userId === "1" ? "新しい表示名" : "今の持ち主",
            }),
          ],
        });
      },
    },
    targets: context.targets,
    observations: context.observations,
    backlog: context.backlog,
    delivery,
    selectTargets: (targets) => targets,
    scheduler: new AdaptivePollScheduler([], Date.now(), {
      minimumRequestSpacingMs: 1,
      activeIntervalMs: 50,
      quietIntervalsMs: [50],
    }),
  });
  await collector.run(controller.signal);
  return { context, polled };
}

/** 移行の前のバージョンで、すべての表に行がある DB。 */
function databaseBeforeMigration(): Database {
  const db = new Database(":memory:", { strict: true });
  db.exec("PRAGMA foreign_keys = ON");
  applyMigrations(db, 8);
  const context = createTestContext(db);
  const receiverId = addReceiver(context);
  // 行の番号が 1 から続かない状態でも、番号を保つことを確認する。
  addTarget(context, { userId: "9", handle: "removed" });
  const targetId = addTarget(context, FORMER);
  addTarget(context, { userId: "3", handle: "disabled" });
  db.exec("DELETE FROM watch_targets WHERE handle = 'removed'");
  db.exec("UPDATE watch_targets SET enabled = 0 WHERE handle = 'disabled'");
  context.targets.markReceiverConfigured(context.receivers.getById(receiverId)!, targetId);
  const routeId = context.routes.add({
    targetId,
    guildId: "g",
    channelId: "c",
    kinds: { replies: false },
    mediaFilter: "photo",
  }).route.id;
  context.guildSettings.setLinkDomain("g", "fixupx.com");
  db.query("INSERT INTO backlog_progress (target_id, not_before) VALUES ($targetId, 't')").run({
    targetId,
  });
  enqueueDelivery(context, {
    targetId,
    routeId,
    postId: "1",
    postUrl: "https://x.com/shared/status/1",
    kindsJson: '["posts"]',
    postCreatedAt: "2026-09-05T00:00:00.000Z",
    source: "internal_graphql",
    sourceRecordId: 1,
    queuedAt: "2026-09-05T00:00:00.000Z",
  });
  context.deliveries.record({
    source: "internal_graphql",
    sourceRecordId: 1,
    routeId,
    attemptedAt: "2026-09-05T00:00:00.000Z",
    status: "sent",
    discordMessageId: "m",
  });
  db.exec(`
    INSERT INTO autopush_frames (id, receiver_id, received_at) VALUES (1, ${receiverId}, 't');
    INSERT INTO parsed_notifications (frame_id, parsed_at, parser_version, notification_kind, target_id)
      VALUES (1, 't', 'v', 'post', ${targetId});
    INSERT INTO internal_graphql_observations
      (id, receiver_id, target_id, fetched_at, completed_at, query_id, endpoint, variables_json, features_json)
      VALUES (1, ${receiverId}, ${targetId}, 't', 't', 'q', 'e', '{}', '{}');
    INSERT INTO internal_graphql_observation_posts
      (observation_id, post_id, types_json, referenced_post_ids_json, is_new)
      VALUES (1, '1', '["original"]', '[]', 1);
    INSERT INTO external_exchanges (source, receiver_id, occurred_at, method, url)
      VALUES ('s', ${receiverId}, 't', 'GET', 'u');
    INSERT INTO process_runs (started_at, version, last_seen_at) VALUES ('t', 'v', 't');
  `);
  return db;
}

/** バージョンの表と監視対象の表の定義を除く、すべての行と、索引とトリガーを含む定義。 */
function dump(db: Database): { rows: Record<string, unknown[]>; schema: unknown[] } {
  const tables = db
    .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name != 'schema_meta'")
    .all() as Array<{ name: string }>;
  return {
    rows: Object.fromEntries(
      tables
        .map(({ name }) => [name, db.query(`SELECT * FROM ${name} ORDER BY 1`).all()] as const)
        .toSorted(([left], [right]) => left.localeCompare(right)),
    ),
    schema: db
      .query(
        `SELECT name, tbl_name, sql FROM sqlite_master
         WHERE sql IS NOT NULL AND name != 'watch_targets' ORDER BY name`,
      )
      .all(),
  };
}

function version(db: Database): number {
  return (db.query("SELECT version FROM schema_meta").get() as { version: number }).version;
}

function count(db: Database, table: string): number {
  return (db.query(`SELECT count(*) AS count FROM ${table}`).get() as { count: number }).count;
}

async function withService(
  run: (tools: {
    context: TestContext;
    service: WatchService;
    requests: Array<{ handle: string; expectedUserId: string | undefined }>;
    failWith: (error: Error) => void;
  }) => Promise<void>,
): Promise<void> {
  const context = createTestContext();
  try {
    addReceiver(context, "a");
    const requests: Array<{ handle: string; expectedUserId: string | undefined }> = [];
    let failure: Error | null = null;
    const supervisor = {
      async configureTarget(
        _receiver: ReceiverRecord,
        handle: string,
        options: { expectedUserId?: string } = {},
      ): Promise<NewTarget> {
        requests.push({ handle, expectedUserId: options.expectedUserId });
        if (failure !== null) throw failure;
        return options.expectedUserId === FORMER.userId ? FORMER : CURRENT;
      },
      requestReconcile: () => undefined,
    };
    const { receivers, targets, routes, guildSettings } = context;
    const service = new WatchService(receivers, targets, routes, supervisor, guildSettings);
    const failWith = (error: Error): void => {
      failure = error;
    };
    await run({ context, service, requests, failWith });
  } finally {
    context.db.close();
  }
}

async function configure(
  responses: object[],
  expectedUserId?: string,
): Promise<{ outcome: unknown; methods: string[] }> {
  const methods: string[] = [];
  const fetchImplementation = (async (_url: unknown, init?: RequestInit) => {
    methods.push(init?.method ?? "GET");
    const next = responses.shift();
    if (next === undefined) throw new Error("予定に無い要求");
    return Response.json(next);
  }) as unknown as typeof fetch;
  const outcome = await configureTargetNotifications(
    { authToken: "a", csrfToken: "c", bearerToken: "b" },
    "example",
    () => {},
    fetchImplementation,
    undefined,
    expectedUserId,
  ).catch((error: unknown) => error);
  return { outcome, methods };
}

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("条件を満たさないまま時間が過ぎた");
    await Bun.sleep(1);
  }
}
