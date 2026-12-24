import { jest } from "bun:test";

/**
 * 偽のタイマーを `ms` だけ進め、その間の処理を次の待機まで進める。
 * 一度に進めないのは、Promise の解決の後で登録される次のタイマーが、その回では起きないためである。
 */
export async function advanceTimers(ms: number): Promise<void> {
  const stepMs = 1_000;
  await flushPromises();
  for (let elapsedMs = 0; elapsedMs < ms; elapsedMs += stepMs) {
    jest.advanceTimersByTime(Math.min(stepMs, ms - elapsedMs));
    await flushPromises();
  }
}

/** 終わりまで待たないのは、待たずに回り続ける壊れ方をしたときに、テストが戻ってこられなくなるためである。 */
export async function flushPromises(): Promise<void> {
  for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
}
