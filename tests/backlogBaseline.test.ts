import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { applyMigrations } from "../src/db/schema";
import {
  addReceiver,
  addTarget,
  createTestContext,
  setRouteCreatedAt,
  type TestContext,
} from "./helpers/database";

function observe(
  context: TestContext,
  input: {
    receiverId: number;
    targetId: number;
    fetchedAt: string;
    status?: number;
    error?: string | null;
    parseError?: string;
    cursor?: string;
  },
): number {
  return context.observations.recordObservation(
    {
      receiverId: input.receiverId,
      targetId: input.targetId,
      fetchedAt: input.fetchedAt,
      completedAt: input.fetchedAt,
      queryId: "q",
      endpoint: "UserTweets",
      variablesJson: JSON.stringify(input.cursor === undefined ? {} : { cursor: input.cursor }),
      featuresJson: "{}",
      transactionId: null,
      responseStatus: input.status ?? 200,
      responseText: "{}",
      rateLimitLimit: null,
      rateLimitRemaining: null,
      rateLimitResetAt: null,
      error: input.error ?? null,
      parseError: input.parseError ?? null,
    },
    [],
  ).observationId;
}

const at = (dayAndHour: string): string => `2026-10-${dayAndHour}:00:00.000Z`;

test("補完の進捗が無い対象の境界は、受信アカウントをまたいで最も古い正常取得から選ぶ", () => {
  const context = createTestContext();
  try {
    const first = addReceiver(context, "a");
    const second = addReceiver(context, "b");
    const targetId = addTarget(context, { handle: "example" });
    const other = addTarget(context, { handle: "other" });
    context.routes.add({ targetId, guildId: "g", channelId: "c" });
    setRouteCreatedAt(context, targetId, "2026-10-01T00:00:00.000Z");
    observe(context, { receiverId: first, targetId, fetchedAt: "2026-09-30T00:00:00.000Z" });
    observe(context, { receiverId: first, targetId: other, fetchedAt: at("01T06") });
    observe(context, { receiverId: first, targetId, fetchedAt: at("01T12"), parseError: "shape" });
    observe(context, { receiverId: first, targetId, fetchedAt: at("01T13"), error: "failed" });
    observe(context, { receiverId: second, targetId, fetchedAt: at("02T00"), status: 401 });
    observe(context, { receiverId: second, targetId, fetchedAt: at("02T01") });
    observe(context, { receiverId: first, targetId, fetchedAt: at("02T02") });

    expect(context.backlog.ensure(targetId, at("07T00"))?.notBefore).toBe(at("02T01"));
  } finally {
    context.db.close();
  }
});

test("補完を始め直すときの境界は、キューに入れ終えた時刻にし、観測だけが新しくても進めない", () => {
  const context = createTestContext();
  try {
    const receiverId = addReceiver(context);
    const targetId = addTarget(context);
    context.routes.add({ targetId, guildId: "g", channelId: "c" });
    setRouteCreatedAt(context, targetId, "2026-10-01T00:00:00.000Z");
    context.backlog.ensure(targetId);
    context.db.run(
      "UPDATE backlog_progress SET state = 'complete', covered_until = '2026-10-02T00:00:00.000Z'",
    );
    observe(context, { receiverId, targetId, fetchedAt: "2026-10-03T00:00:00.000Z" });
    expect(context.backlog.ensure(targetId)?.notBefore).toBe("2026-10-02T00:00:00.000Z");

    setRouteCreatedAt(context, targetId, "2026-10-02T12:00:00.000Z");
    expect(context.backlog.ensure(targetId)?.notBefore).toBe("2026-10-02T12:00:00.000Z");
  } finally {
    context.db.close();
  }
});

test("スキーマ 9 からの移行で、対象ごとの最後の正常な通常取得までを取得済みにする", () => {
  const db = new Database(":memory:", { strict: true });
  try {
    db.exec("PRAGMA foreign_keys = ON");
    applyMigrations(db, 9);
    const context = createTestContext(db);
    const first = addReceiver(context, "a");
    const second = addReceiver(context, "b");
    const observed = addTarget(context, { handle: "observed" });
    const failing = addTarget(context, { handle: "failing" });
    for (const targetId of [observed, failing]) {
      db.query("INSERT INTO backlog_progress (target_id, not_before) VALUES ($targetId, 't')").run({
        targetId,
      });
    }
    observe(context, { receiverId: first, targetId: observed, fetchedAt: at("01T00") });
    observe(context, { receiverId: second, targetId: observed, fetchedAt: at("02T00") });
    observe(context, {
      receiverId: second,
      targetId: observed,
      fetchedAt: at("03T00"),
      cursor: "c",
    });
    observe(context, {
      receiverId: first,
      targetId: observed,
      fetchedAt: at("04T00"),
      status: 429,
    });
    observe(context, {
      receiverId: first,
      targetId: observed,
      fetchedAt: at("05T00"),
      error: "failed",
    });
    observe(context, {
      receiverId: first,
      targetId: observed,
      fetchedAt: at("06T00"),
      parseError: "p",
    });
    observe(context, { receiverId: first, targetId: failing, fetchedAt: at("07T00"), status: 401 });

    applyMigrations(db);

    expect(
      db
        .query(
          `SELECT target_id AS targetId, covered_until AS coveredUntil
           FROM backlog_progress ORDER BY target_id`,
        )
        .all(),
    ).toEqual([
      { targetId: observed, coveredUntil: at("02T00") },
      { targetId: failing, coveredUntil: null },
    ]);
  } finally {
    db.close();
  }
});
