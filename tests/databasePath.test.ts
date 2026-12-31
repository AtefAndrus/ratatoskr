import { expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { loadConfig } from "../src/config";
import { openDatabase } from "../src/db";

const cli = join(import.meta.dir, "../src/cli.ts");
const config = join(import.meta.dir, "../src/config/index.ts");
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

test("新規 DB と再起動時の DB は WAL と共有メモリも所有者だけが読める", () => {
  withDirectory((directory) => {
    const path = join(directory, "data", "bot.db");
    const files = [path, path + "-wal", path + "-shm"];
    using db = openDatabase(path);
    db.exec("CREATE TABLE sample (id INTEGER)");
    expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
    expect(files.map((file) => statSync(file).mode & 0o777)).toEqual([0o600, 0o600, 0o600]);
    for (const file of files) chmodSync(file, 0o664);
    using reopened = openDatabase(path);
    reopened.exec("INSERT INTO sample VALUES (1)");
    expect(files.map((file) => statSync(file).mode & 0o777)).toEqual([0o600, 0o600, 0o600]);
  });
});

test("作成前の DB を指すリンクでも実体と同じ場所の補助ファイルを保護する", () => {
  withDirectory((directory) => {
    const path = join(directory, "target.db");
    const link = join(directory, "link.db");
    symlinkSync("target.db", link);
    using db = openDatabase(link);
    db.exec("CREATE TABLE sample (id INTEGER)");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(path + "-wal").mode & 0o777).toBe(0o600);
    expect(statSync(path + "-shm").mode & 0o777).toBe(0o600);
  });
});

test.each([".env.local", ".env"])("空の DATABASE_PATH を %s で上書きしない", (file) => {
  withDirectory((directory) => {
    writeFileSync(join(directory, file), "DATABASE_PATH=other.db");
    const bot = Bun.spawnSync(
      [process.execPath, "-e", `require('${config}').loadConfigFromEnvFiles()`],
      {
        cwd: directory,
        env: { ...env, DATABASE_PATH: "" },
      },
    );
    const result = runCli(directory, "", "watch:list");
    expect([bot.exitCode, result.exitCode, existsSync(join(directory, "other.db"))]).toEqual([
      1,
      1,
      false,
    ]);
    expect(bot.stderr.toString()).toContain("DATABASE_PATH が空です");
    expect(result.stderr.toString()).toContain("DATABASE_PATH が空です");
  });
});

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
