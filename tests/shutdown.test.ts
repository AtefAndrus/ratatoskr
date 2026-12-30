import { expect, test } from "bun:test";

for (const [reason, code] of [
  ["uncaughtException", 1],
  ["backgroundTaskFailed", 1],
  ["SIGTERM", 0],
  ["SIGINT", 0],
] as const) {
  test(`${reason} で後処理を終えて終了コード ${code} を返す`, () => {
    const result = Bun.spawnSync([
      process.execPath,
      "-e",
      `
      import { createShutdown } from "./src/index";
      const controller = new AbortController();
      const task = new Promise(resolve => controller.signal.addEventListener("abort", () => {
        setTimeout(() => {
          console.log("settled");
          resolve();
        }, 10);
      }));
      const shutdown = createShutdown(controller, [task], async reason => {
        console.log("cleanup:" + reason);
      });
      shutdown("${reason}");
      shutdown("SIGTERM");
    `,
    ]);
    expect(result.stdout.toString().match(/settled|cleanup:\w+/g)).toEqual([
      "settled",
      "cleanup:" + reason,
    ]);
    expect(result.exitCode).toBe(code);
  });
}

test("内部エラーで背景処理が終了しなくても期限で打ち切る", () => {
  const result = Bun.spawnSync([
    process.execPath,
    "-e",
    `
    import { createShutdown } from "./src/index";
    const schedule = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms) => {
      console.log("deadline:" + ms);
      return schedule(fn, 10);
    };
    schedule(() => process.exit(2), 1000);
    const shutdown = createShutdown(new AbortController(), [new Promise(() => {})], async () => {});
    shutdown("uncaughtException");
  `,
  ]);
  expect(result.stdout.toString()).toContain("deadline:30000");
  expect(result.exitCode).toBe(1);
});
