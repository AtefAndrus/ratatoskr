import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openDatabase } from "../src/db";
import { addTarget, createTestContext } from "./helpers/database";

test("チャンネルを削除した後も ID で投稿先を外せる", () => {
  const dir = mkdtempSync(join(tmpdir(), "watch-"));
  const path = join(dir, "test.db");
  const context = createTestContext(openDatabase(path));
  try {
    const id = addTarget(context, { handle: "example", userId: "123" });
    context.routes.add({ targetId: id, guildId: "1", channelId: "2" });
    const run = (...args: string[]) =>
      Bun.spawnSync([process.execPath, "src/cli.ts", ...args], {
        env: { DATABASE_PATH: path },
      });
    expect(run("watch:list").stdout.toString()).toContain("user:123");
    expect(run("watch:remove", "123", "3").stderr.toString()).toContain(
      "指定した投稿先が見つかりません",
    );
    expect(run("watch:remove", "456", "2").exitCode).toBe(1);
    expect(context.routes.listAll()).toHaveLength(1);
    expect(run("watch:remove", "user:123", "channel:2").exitCode).toBe(0);
    expect(context.routes.listAll()).toHaveLength(0);
    expect(context.targets.getById(id)?.enabled).toBe(false);
  } finally {
    context.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
