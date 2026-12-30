import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadConfig } from "../src/config";

const cli = join(import.meta.dir, "../src/cli.ts");
const env = { DISCORD_TOKEN: "t", DISCORD_APPLICATION_ID: "a" };

/** 相対パスと .env の読み込みがリポジトリに届かないよう、一時ディレクトリで実行する。 */
function withDirectory(run: (directory: string) => void): void {
  const directory = mkdtempSync(join(tmpdir(), "database-path-"));
  try {
    run(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function runCli(directory: string, databasePath: string, command: string) {
  return Bun.spawnSync([process.execPath, cli, command], {
    cwd: directory,
    env: { DATABASE_PATH: databasePath },
  });
}

test.each(["", "  "])(
  "DATABASE_PATH が %j なら Bot も CLI も拒否し、CLI は DB を作らない",
  (value) => {
    withDirectory((directory) => {
      expect(() => loadConfig({ ...env, DATABASE_PATH: value })).toThrow("DATABASE_PATH が空です");
      const result = runCli(directory, value, "watch:list");
      expect(result.stderr.toString()).toContain("DATABASE_PATH が空です");
      expect(result.exitCode).toBe(1);
      expect(readdirSync(directory)).toEqual([]);
      expect(runCli(directory, value, "help").exitCode).toBe(0);
    });
  },
);

test("前後の空白は Bot も CLI も削り、空白を含む名前のディレクトリを作らない", () => {
  withDirectory((directory) => {
    const value = " data/bot.db ";
    expect(loadConfig({ ...env, DATABASE_PATH: value }).databasePath).toBe("data/bot.db");
    expect(runCli(directory, value, "watch:list").exitCode).toBe(0);
    expect(readdirSync(directory)).toEqual(["data"]);
    expect(existsSync(join(directory, "data/bot.db"))).toBe(true);
  });
});
