import { Database } from "bun:sqlite";
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
} from "node:fs";
import { dirname } from "node:path";

import { logger } from "../utils/logger";
import { applyMigrations } from "./schema";

function restrictAccess(file: string): void {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || (stat.mode & 0o077) === 0) return;
  try {
    chmodSync(file, 0o600);
  } catch (error) {
    // 別の接続が最後に閉じると SQLite は補助ファイルを削除する。
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    // ボリュームのグループ権限で書けても、別の UID が作ったファイルは chmod できない。
    logger.warn("DB ファイルの権限を変更できません。所有者とアクセス権を確認してください", {
      file,
      error,
    });
  }
}

function restrictSidecars(filename: string): void {
  restrictAccess(`${filename}-wal`);
  restrictAccess(`${filename}-shm`);
}

function prepareDatabaseFile(filename: string): string {
  // SQLite は本体のモードを WAL と共有メモリに引き継ぐので、開いてからでは作成直後に読まれうる。
  // 既存の DB をここで開いて閉じると、同じプロセスの別接続が持つ SQLite のロックまで外れる。
  if (!existsSync(filename)) closeSync(openSync(filename, "a", 0o600));
  const path = realpathSync(filename);
  restrictAccess(path);
  restrictSidecars(path);
  return path;
}

export function openDatabase(filename: string): Database {
  if (filename !== ":memory:") {
    mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
    filename = prepareDatabaseFile(filename);
  }
  const database = new Database(filename, { create: true, strict: true });
  database.exec("PRAGMA foreign_keys = ON");
  database.exec("PRAGMA busy_timeout = 5000");
  if (filename !== ":memory:") {
    database.exec("PRAGMA journal_mode = WAL");
    database.exec("PRAGMA synchronous = NORMAL");
  }
  applyMigrations(database);
  // 本体の chmod が許されなかった場合も、この接続で作った補助ファイルは制限できる。
  if (filename !== ":memory:") restrictSidecars(filename);
  return database;
}
