import { type Database, SQLiteError } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openDatabase } from "../src/db";
import { applyRetentionInChunks } from "../src/maintenance/retention";
import {
  addReceiver,
  addTarget,
  createTestContext,
  enqueueDelivery,
  type TestContext,
} from "./helpers/database";

const NOW = "2026-09-05T00:00:00.000Z";

describe("同じ DB を開いた別の接続の書き込み", () => {
  test("行を読んでから書くまでに別の接続が書こうとしても、投稿をキューへ入れて取得できる", async () => {
    await withTwoConnections((context, interruptReads) => {
      const targetId = addTarget(context);
      const routeId = context.routes.add({ targetId, guildId: "g", channelId: "c" }).route.id;
      const attempts = interruptReads();

      enqueueDelivery(context, {
        targetId,
        routeId,
        postId: "1",
        postUrl: "https://x.com/example/status/1",
        kindsJson: '["posts"]',
        postCreatedAt: NOW,
        source: "webpush",
        sourceRecordId: 1,
        queuedAt: NOW,
      });
      const [key] = context.deliveries.listReadyKeys();

      expect(context.deliveries.claimQueued(key!, NOW)).toMatchObject({ state: "sending" });
      expect(attempts.count).toBeGreaterThan(0);
      expect(attempts.refused).toBe(attempts.count);
    });
  });

  test("期限の過ぎた行を読んでから消すまでに別の接続が書こうとしても、整理を終える", async () => {
    await withTwoConnections(async (context, interruptReads) => {
      const receiverId = addReceiver(context);
      const targetId = addTarget(context);
      context.db
        .query(
          `INSERT INTO internal_graphql_observations (
             receiver_id, target_id, fetched_at, completed_at, query_id, endpoint,
             variables_json, features_json, response_status, response_text
           ) VALUES ($receiverId, $targetId, $at, $at, 'q', 'https://x.com', '{}', '{}', 200, 'raw')`,
        )
        .run({ receiverId, targetId, at: "2026-09-01T00:00:00.000Z" });
      const attempts = interruptReads();

      await applyRetentionInChunks({
        maintenance: context.maintenance,
        rawBefore: NOW,
        rowsBefore: NOW,
        auditBefore: NOW,
        watermarks: new Map(),
      });

      expect(
        context.db.query("SELECT count(*) AS count FROM internal_graphql_observations").get(),
      ).toEqual({ count: 0 });
      expect(attempts.count).toBeGreaterThan(0);
      expect(attempts.refused).toBe(attempts.count);
    });
  });
});

/** `interruptReads` の後は、片方の接続がトランザクションの中で行を読むたびに、もう片方が書き込みを試みる。 */
async function withTwoConnections(
  run: (context: TestContext, interruptReads: () => Attempts) => void | Promise<void>,
): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "ratatoskr-concurrent-"));
  const path = join(directory, "ratatoskr.sqlite");
  const db = openDatabase(path);
  const other = openDatabase(path);
  other.exec("PRAGMA busy_timeout = 0");
  try {
    await run(createTestContext(db), () => interruptReadsWith(db, other));
  } finally {
    db.close();
    other.close();
    rmSync(directory, { recursive: true });
  }
}

interface Attempts {
  count: number;
  refused: number;
}

function interruptReadsWith(db: Database, other: Database): Attempts {
  const attempts = { count: 0, refused: 0 };
  const interrupt = (): void => {
    attempts.count += 1;
    try {
      other.exec("UPDATE watch_targets SET display_name = display_name || '.'");
    } catch (error) {
      if (!(error instanceof SQLiteError) || error.code !== "SQLITE_BUSY") throw error;
      attempts.refused += 1;
    }
  };
  const query = db.query.bind(db);
  db.query = ((sql: string) => {
    const statement = query(sql);
    if (!db.inTransaction || !sql.trimStart().startsWith("SELECT")) return statement;
    return new Proxy(statement, {
      get(target, property) {
        const value: unknown = Reflect.get(target, property, target);
        if (typeof value !== "function") return value;
        return (...args: unknown[]): unknown => {
          const result: unknown = Reflect.apply(value, target, args);
          if (property === "get" || property === "all") interrupt();
          return result;
        };
      },
    });
  }) as typeof db.query;
  return attempts;
}
