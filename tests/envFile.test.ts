import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { lstatSync, mkdtempSync, readFileSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { upsertEnvValue } from "../src/utils/envFile";

// 子プロセスの Bun の起動は、混んだ計算機では既定の 5 秒に収まらないことがある
setDefaultTimeout(30_000);

describe("upsertEnvValue", () => {
  test("既存行を残したまま変数を追加・更新し、権限 0600 で保存する", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "ratatoskr-env-")), ".env.local");
    await upsertEnvValue(file, "DISCORD_TOKEN", "first");
    await upsertEnvValue(file, "DISCORD_APPLICATION_ID", "123");
    await upsertEnvValue(file, "DISCORD_TOKEN", "second value");

    expect(readFileSync(file, "utf8")).toBe(
      'DISCORD_TOKEN="second value"\nDISCORD_APPLICATION_ID=123\n',
    );
    expect(statSync(file).mode & 0o777).toBe(0o600);
    await expect(upsertEnvValue(file, "bad-name", "x")).rejects.toThrow("環境変数名が不正です");
    await expect(upsertEnvValue(file, "X", "a\nb")).rejects.toThrow("改行");
  });

  test("保存した値は、Bun の自動読み込みでも loadEnvFile でも元の値に戻る", async () => {
    const directory = mkdtempSync(join(tmpdir(), "ratatoskr-env-"));
    const values = [
      "plain",
      "a b",
      'a"b',
      'a "b',
      "a'b",
      "a 'b",
      `a"b'c`,
      '"quoted"',
      "'quoted'",
      "`quoted`",
      "a#b",
      " a ",
      "a$",
      "a\\nb",
      "a\\nb c",
      `a "b'c`,
      "a b\\",
    ];
    for (const [index, value] of values.entries()) {
      await upsertEnvValue(join(directory, ".env.local"), `VALUE_${index}`, value);
    }
    const print = `console.log(JSON.stringify([${values.map((_, index) => `process.env.VALUE_${index}`).join()}]))`;
    const load = `import { loadEnvFile } from ${JSON.stringify(join(import.meta.dir, "../src/config"))}; loadEnvFile();`;
    const read = (args: string[]): unknown => {
      const child = Bun.spawnSync([process.execPath, ...args], {
        cwd: directory,
        env: { PATH: process.env.PATH ?? "" },
      });
      return JSON.parse(child.stdout.toString());
    };

    expect(read(["-e", print])).toEqual(values);
    expect(read(["--no-env-file", "-e", `${load} ${print}`])).toEqual(values);
  });

  test("元の値に戻せない値は保存しない", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "ratatoskr-env-")), ".env.local");
    await upsertEnvValue(file, "VALUE", "before");
    for (const value of ["$HOME", "a\\$", `#a"b'c`, " a\\"]) {
      await expect(upsertEnvValue(file, "VALUE", value)).rejects.toThrow(
        "読み込むときに元に戻せない値です",
      );
    }
    expect(readFileSync(file, "utf8")).toBe("VALUE=before\n");
  });

  test("既存のファイルを読めなければ、書き換えずに例外にする", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "ratatoskr-env-")), ".env.local");
    // 読み取りの権限を外す方法では、root で動かすと読めてしまう
    symlinkSync(file, file);

    await expect(upsertEnvValue(file, "VALUE", "after")).rejects.toThrow("ELOOP");
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
  });
});
