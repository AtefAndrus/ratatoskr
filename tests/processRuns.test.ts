import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openDatabase } from "../src/db";
import { ProcessRunRepository } from "../src/db/repositories/processRuns";
import { SCHEMA_VERSION } from "../src/db/schema";
import { startProcessRun } from "../src/services/processRun";
import { logger } from "../src/utils/logger";
import { createTestContext } from "./helpers/database";

test("稼働記録の開始、最終確認、停止を保存し、id で続きが読める", () => {
  const context = createTestContext();
  try {
    const runs = context.processRuns;
    const startedAt = new Date("2026-09-03T00:00:00.000Z");
    const lastSeenAt = new Date("2026-09-03T00:01:00.000Z");
    const stoppedAt = new Date("2026-09-03T00:01:02.000Z");
    const first = runs.start("1.0.0", startedAt);
    expect(runs.listRecent(1)).toEqual([
      {
        id: first,
        version: "1.0.0",
        startedAt: startedAt.toISOString(),
        lastSeenAt: startedAt.toISOString(),
        stoppedAt: null,
        stopReason: null,
      },
    ]);
    const second = runs.start("1.1.0", stoppedAt);
    runs.heartbeat(first, lastSeenAt);
    runs.stop(first, "SIGTERM", stoppedAt);
    expect(runs.listRecent(1)).toMatchObject([
      { id: second, lastSeenAt: stoppedAt.toISOString(), stoppedAt: null },
    ]);
    expect(runs.listRecent(1, second)).toEqual([
      {
        id: first,
        version: "1.0.0",
        startedAt: startedAt.toISOString(),
        lastSeenAt: lastSeenAt.toISOString(),
        stoppedAt: stoppedAt.toISOString(),
        stopReason: "SIGTERM",
      },
    ]);
  } finally {
    context.db.close();
  }
});

test("稼働記録の開始に失敗しても例外を返さず更新と停止を設定しない", () => {
  const warn = spyOn(logger, "warn").mockImplementation(() => {});
  try {
    const error = new Error("database write failed");
    const run = startProcessRun(
      {
        start() {
          throw error;
        },
        heartbeat() {
          throw new Error("Unexpected heartbeat");
        },
        stop() {
          throw new Error("Unexpected stop");
        },
      },
      "1.0.0",
    );
    expect(run).toBeNull();
    expect(warn).toHaveBeenCalledWith("Failed to record process start", { error });
  } finally {
    warn.mockRestore();
  }
});

test("稼働記録の最終確認と停止に失敗しても例外を返さない", () => {
  const warn = spyOn(logger, "warn").mockImplementation(() => {});
  try {
    const error = new Error("database write failed");
    const run = startProcessRun(
      {
        start: () => 5,
        heartbeat(id) {
          expect(id).toBe(5);
          throw error;
        },
        stop(id, reason) {
          expect([id, reason]).toEqual([5, "SIGINT"]);
          throw error;
        },
      },
      "1.0.0",
    );
    expect(run).not.toBeNull();
    run!.heartbeat();
    run!.stop("SIGINT");
    expect(warn.mock.calls).toEqual([
      ["Failed to record process heartbeat", { error }],
      ["Failed to record process stop", { error }],
    ]);
  } finally {
    warn.mockRestore();
  }
});

test("スキーマ 7 の DB に稼働記録と失敗時刻の索引を足し、既存行を保ったまま開き直せる", () => {
  const directory = mkdtempSync(join(tmpdir(), "ratatoskr-schema-7-"));
  const path = join(directory, "test.db");
  try {
    const old = openDatabase(path);
    try {
      // 追加されたオブジェクトを除いて旧スキーマを作る。従来の全表と索引をテストに複写しない。
      old.transaction(() =>
        old.exec(`
        DROP TABLE process_runs;
        DROP INDEX internal_graphql_observations_error_fetched_idx;
        ALTER TABLE backlog_progress DROP COLUMN covered_until;
        UPDATE schema_meta SET version = 7;
        INSERT INTO external_exchanges (source, occurred_at, method, url)
        VALUES ('x_push_registration', '2026-09-01T00:00:00.000Z', 'GET', 'https://example.test');
      `),
      )();
    } finally {
      old.close();
    }

    for (const opening of [1, 2]) {
      const db = openDatabase(path);
      try {
        expect(db.query("SELECT version FROM schema_meta").get()).toEqual({
          version: SCHEMA_VERSION,
        });
        expect(db.query("SELECT id, source FROM external_exchanges").all()).toEqual([
          { id: 1, source: "x_push_registration" },
        ]);
        expect(
          db
            .query(`
          SELECT name, type FROM sqlite_schema
          WHERE name IN ('process_runs', 'internal_graphql_observations_error_fetched_idx')
          ORDER BY name`)
            .all(),
        ).toEqual([
          { name: "internal_graphql_observations_error_fetched_idx", type: "index" },
          { name: "process_runs", type: "table" },
        ]);
        const runs = new ProcessRunRepository(db);
        if (opening === 1) runs.start("1.0.0", new Date("2026-09-03T00:00:00.000Z"));
        expect(runs.listRecent(10)).toMatchObject([{ id: 1, version: "1.0.0" }]);
      } finally {
        db.close();
      }
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
