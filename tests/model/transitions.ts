/** TLC が出力したモデルの遷移 1 つ。状態は、変数をモデルの宣言の順に並べたもの。 */
export interface Transition {
  from: string;
  action: string;
  argument: number;
  to: string;
}

const LINE = /^"EDGE (.*)"$/;
const STATE_COUNT = /(\d+) distinct states found, 0 states left on queue/;

/** `Log` が出力した行を読む。順序対と集合は JSON の配列に変える。 */
export function parseTransitions(output: string): Transition[] {
  const transitions = new Map<string, Transition>();
  for (const line of output.split("\n")) {
    if (!line.includes("EDGE")) continue;
    const match = LINE.exec(line.trim());
    if (match === null) throw new Error(`遷移の行を読めません: ${line}`);
    const json = match[1]!
      .replaceAll('\\"', '"')
      .replaceAll(/<<|\{/g, "[")
      .replaceAll(/>>|\}/g, "]")
      .replaceAll("TRUE", "true")
      .replaceAll("FALSE", "false");
    const [from, action, argument, to] = JSON.parse(json) as [unknown, string, number, unknown];
    const transition = { from: JSON.stringify(from), action, argument, to: JSON.stringify(to) };
    transitions.set(JSON.stringify(transition), transition);
  }
  const states = new Set([...transitions.values()].flatMap(({ from, to }) => [from, to]));
  const expected = Number(STATE_COUNT.exec(output)?.[1]);
  if (states.size !== expected) {
    throw new Error(`状態の数が TLC と違います: ${states.size} (TLC は ${expected})`);
  }
  return [...transitions.values()];
}

/** 環境変数の遷移を読み、このプロセスが受け持つ道筋を選ぶ。道筋はたがいに独立なので、分けて並べて再生できる。 */
export async function loadPaths(
  maxCoveredHops = 0,
): Promise<{ transitions: Transition[]; paths: Transition[][] }> {
  const {
    MODEL_TRANSITIONS: file,
    MODEL_SHARD: shard = "0",
    MODEL_SHARDS: shards = "1",
  } = process.env;
  if (file === undefined) throw new Error("MODEL_TRANSITIONS に、TLC の出力のパスを渡す");
  const transitions = parseTransitions(await Bun.file(file).text());
  const paths = coveringPaths(transitions, maxCoveredHops);
  if (new Set(paths.flat()).size !== transitions.length || paths.length === 0) {
    throw new Error("すべての遷移を通る道筋を作れません");
  }
  return {
    transitions,
    paths: paths.filter((_, index) => index % Number(shards) === Number(shard)),
  };
}

/**
 * すべての遷移を 1 回以上通る、初期状態からの道筋の一覧を作る。
 * 初期状態は、TLC が最初に展開する状態である。
 * `maxCoveredHops` は、道筋を延ばすとき、通過済みの遷移を続けて挟んでよい数である。
 */
export function coveringPaths(
  transitions: readonly Transition[],
  maxCoveredHops: number,
): Transition[][] {
  const initial = transitions[0]?.from;
  if (initial === undefined) return [];
  const outgoing = Map.groupBy(transitions, (transition) => transition.from);
  const reachedBy = new Map<string, Transition | null>([[initial, null]]);
  const order = [initial];
  for (const state of order) {
    for (const transition of outgoing.get(state) ?? []) {
      if (reachedBy.has(transition.to)) continue;
      reachedBy.set(transition.to, transition);
      order.push(transition.to);
    }
  }
  const uncovered = new Set(transitions);
  const paths: Transition[][] = [];
  for (const start of transitions) {
    if (!uncovered.has(start)) continue;
    const path: Transition[] = [];
    let state = start.from;
    for (
      let step = reachedBy.get(state);
      step !== null && step !== undefined;
      step = reachedBy.get(state)
    ) {
      path.unshift(step);
      state = step.from;
    }
    let next: Transition[] | undefined = [start];
    while (next !== undefined) {
      path.push(...next);
      for (const transition of next) uncovered.delete(transition);
      next = nearestUncovered(next.at(-1)!.to, outgoing, uncovered, maxCoveredHops);
    }
    for (const transition of path) uncovered.delete(transition);
    paths.push(path);
  }
  return paths;
}

/** まだ通っていない遷移のうち、いちばん近いものまでの道筋。 */
function nearestUncovered(
  from: string,
  outgoing: ReadonlyMap<string, readonly Transition[]>,
  uncovered: ReadonlySet<Transition>,
  maxCoveredHops: number,
): Transition[] | undefined {
  const seen = new Set([from]);
  const queue: Array<{ state: string; hops: Transition[] }> = [{ state: from, hops: [] }];
  for (const { state, hops } of queue) {
    for (const transition of outgoing.get(state) ?? []) {
      if (uncovered.has(transition)) return [...hops, transition];
      if (hops.length === maxCoveredHops || seen.has(transition.to)) continue;
      seen.add(transition.to);
      queue.push({ state: transition.to, hops: [...hops, transition] });
    }
  }
  return undefined;
}
