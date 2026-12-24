import { expect, spyOn, test } from "bun:test";

import { clearRecentLogs, getRecentLogs } from "../src/utils/logger";
import { noteActivity, startStallWatch } from "../src/utils/stallWatch";

function stallLines(): string[] {
  return getRecentLogs({ level: "warn" }).filter((line) => line.includes("Event loop stalled"));
}

// 処理の記録は監視を張り直しても残るので、テストごとに時刻を戻さず、実際の時刻より先に置く
let nowMs = performance.now() * 1_000;

function manualWatch(): {
  advance: (ms: number) => void;
  tick: () => void;
  stop: () => void;
  isTimerCleared: () => boolean;
} & Disposable {
  let onTick: (() => void) | null = null;
  let intervalMs = 0;
  let isTimerCleared = false;
  const timer = {};
  const spies = [
    spyOn(performance, "now").mockImplementation(() => nowMs),
    spyOn(globalThis, "setInterval").mockImplementation(((callback: () => void, ms: number) => {
      onTick = callback;
      intervalMs = ms;
      return timer;
    }) as unknown as typeof setInterval),
    spyOn(globalThis, "clearInterval").mockImplementation((cleared) => {
      if ((cleared as unknown) === timer) isTimerCleared = true;
    }),
  ];
  const controller = new AbortController();
  clearRecentLogs();
  startStallWatch(controller.signal);
  return {
    advance: (ms) => {
      nowMs += ms;
    },
    tick: () => {
      nowMs += intervalMs;
      onTick?.();
    },
    stop: () => controller.abort(),
    isTimerCleared: () => isTimerCleared,
    [Symbol.dispose]: () => {
      controller.abort();
      for (const spy of spies) spy.mockRestore();
    },
  };
}

test("周期の処理が 1 秒以上遅れたときだけ、遅れの長さをログに出す", () => {
  using watch = manualWatch();

  watch.advance(999);
  watch.tick();
  expect(stallLines()).toEqual([]);

  watch.advance(1_000);
  watch.tick();
  watch.tick();
  expect(stallLines()).toHaveLength(1);
  expect(stallLines()[0]).toContain('"stalledMs":1000');
});

test("止まっていた区間に記録した処理と、その直前の処理だけをログに出す", () => {
  using watch = manualWatch();

  noteActivity("earlier step");
  watch.advance(1);
  noteActivity("before stall");
  watch.tick();
  noteActivity("first blocking step");
  watch.advance(700);
  noteActivity("second blocking step");
  watch.advance(800);
  watch.tick();

  const details = JSON.parse(stallLines()[0]!.replace(/^.*Event loop stalled /, "")) as {
    activities: Array<{ label: string }>;
    lastActivityBefore: { label: string };
  };
  expect(details.activities.map((activity) => activity.label)).toEqual([
    "first blocking step",
    "second blocking step",
  ]);
  expect(details.lastActivityBefore.label).toBe("before stall");
});

test("停止の指示で周期の処理を外す", () => {
  using watch = manualWatch();

  expect(watch.isTimerCleared()).toBe(false);
  watch.stop();
  expect(watch.isTimerCleared()).toBe(true);
});

test("本物のタイマーでも、同期の処理でイベントループが止まるとログに出す", async () => {
  // しきい値の 1 秒を実時間で待たないよう、監視から見た時間だけを 20 倍に速める
  const speed = 20;
  const realNow = performance.now.bind(performance);
  const realSetInterval = globalThis.setInterval;
  const clock = spyOn(performance, "now").mockImplementation(() => realNow() * speed);
  const interval = spyOn(globalThis, "setInterval").mockImplementation(((
    callback: () => void,
    ms: number,
  ) => realSetInterval(callback, ms / speed)) as unknown as typeof setInterval);
  const controller = new AbortController();
  clearRecentLogs();
  try {
    startStallWatch(controller.signal);
    noteActivity("blocking step");
    const until = realNow() + 1_500 / speed;
    while (realNow() < until) {
      // 同期の重い処理の代わりにイベントループを止める
    }
    // 混んだ計算機では別の停止も記録されうるので、件数は見ない
    const logged = (): boolean =>
      stallLines().some((line) => line.includes('"label":"blocking step"'));
    // 検知が壊れても、差し替えた時計を戻してから失敗するように、待つ回数に上限を置く
    for (let waits = 0; !logged() && waits < 2_000; waits++) await Bun.sleep(1);
    expect(logged()).toBe(true);
  } finally {
    controller.abort();
    interval.mockRestore();
    clock.mockRestore();
  }
});
