import { afterEach, describe, expect, jest, type Mock, spyOn, test } from "bun:test";

import * as autopush from "../src/autopush/client";
import { ReceiverSupervisor } from "../src/services/receiverSupervisor";
import * as webPushKeys from "../src/webpush/keys";
import * as clientTransactionId from "../src/x/clientTransactionId";
import { InternalGraphqlConfigurationProvider } from "../src/x/internalGraphqlConfiguration";
import { addReceiver, addTarget, createTestContext, type TestContext } from "./helpers/database";
import { advanceTimers } from "./helpers/timers";
import { userResponse } from "./helpers/xUser";

const SUMMARY = '{"receiver":"receiver-a","handle":"example"}';

interface Configured {
  outcome: unknown;
  /** 保存されたやり取り。古い順。 */
  exchanges: ReturnType<TestContext["exchanges"]["listRecent"]>;
  /** それぞれの要求を送った時点で、保存済みだったやり取りの数。 */
  savedBefore: number[];
}

/** 応答を順に返す fetch に差し替えて、監視対象を設定する。 */
async function configure(
  responses: Array<Response | Error | ((init: RequestInit) => Response)>,
  signal?: AbortSignal,
): Promise<Configured> {
  const context = createTestContext();
  const saved = () => context.exchanges.listRecent(10, "x_target_notifications");
  const savedBefore: number[] = [];
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
    _url: unknown,
    init: RequestInit,
  ) => {
    savedBefore.push(saved().length);
    const next = responses.shift();
    if (next === undefined) throw new Error("予定に無い要求");
    if (next instanceof Error) throw next;
    return typeof next === "function" ? next(init) : next;
  }) as unknown as typeof fetch);
  try {
    const supervisor = new ReceiverSupervisor({
      ...context,
      delivery: null,
      internalGraphqlConfiguration: new InternalGraphqlConfigurationProvider(() => {}),
      internalPollEnabled: false,
    });
    const receiver = context.receivers.getById(addReceiver(context))!;
    const outcome = await supervisor
      .configureTarget(receiver, "example", { signal })
      .catch((error: unknown) => error);
    return { outcome, exchanges: saved().toReversed(), savedBefore };
  } finally {
    fetchSpy.mockRestore();
    context.db.close();
  }
}

describe("監視対象の設定で X とやり取りした記録", () => {
  test("成功した設定は、応答を受け取るたびに、すべての応答を保存する", async () => {
    const { outcome, exchanges, savedBefore } = await configure([
      Response.json(userResponse(false)),
      new Response("followed"),
      new Response("updated"),
      Response.json(userResponse(true)),
    ]);

    expect(outcome).toMatchObject({ userId: "42", handle: "example" });
    expect(savedBefore).toEqual([0, 1, 2, 3]);
    expect(
      exchanges.map(({ method, url, responseText }) => [
        method,
        new URL(url).pathname,
        responseText,
      ]),
    ).toEqual([
      ["GET", expect.stringContaining("/UserByScreenName"), JSON.stringify(userResponse(false))],
      ["POST", "/i/api/1.1/friendships/create.json", "followed"],
      ["POST", "/i/api/1.1/friendships/update.json", "updated"],
      ["GET", expect.stringContaining("/UserByScreenName"), JSON.stringify(userResponse(true))],
    ]);
    for (const lookup of [exchanges[0]!, exchanges[3]!]) {
      expect(JSON.parse(new URL(lookup.url).searchParams.get("variables") ?? "null")).toMatchObject(
        { screen_name: "example" },
      );
    }
    for (const exchange of exchanges) {
      expect(exchange).toMatchObject({
        receiverId: 1,
        requestSummaryJson: SUMMARY,
        responseStatus: 200,
        error: null,
      });
    }
  });

  test("途中で拒否された設定も、拒否された応答までを保存する", async () => {
    const { outcome, exchanges } = await configure([
      Response.json(userResponse(false)),
      new Response("denied", { status: 403 }),
    ]);

    const message =
      "X非公開APIの呼び出しが失敗しました: POST /i/api/1.1/friendships/create.json HTTP 403";
    expect(outcome).toEqual(new Error(message));
    expect(exchanges).toMatchObject([
      {
        method: "GET",
        responseStatus: 200,
        responseText: JSON.stringify(userResponse(false)),
        error: null,
      },
      {
        receiverId: 1,
        method: "POST",
        url: "https://x.com/i/api/1.1/friendships/create.json",
        requestSummaryJson: SUMMARY,
        responseStatus: 403,
        responseText: "denied",
        error: message,
      },
    ]);
  });

  test("応答が返らなかった要求は、状態コードと本文を空にして理由を保存する", async () => {
    const failure = new Error("connection reset");
    const { outcome, exchanges } = await configure([failure]);

    expect(outcome).toBe(failure);
    expect(exchanges).toMatchObject([
      {
        method: "GET",
        occurredAt: expect.any(String),
        responseStatus: null,
        responseText: null,
        error: "connection reset",
      },
    ]);
  });

  test("成功の状態コードで読めない本文が返ったときも、その本文を保存する", async () => {
    const { outcome, exchanges } = await configure([new Response("<html>")]);

    expect(outcome).toBeInstanceOf(SyntaxError);
    expect(exchanges).toMatchObject([{ responseStatus: 200, responseText: "<html>", error: null }]);
  });

  test("本文を読み取れなかった応答は、状態コードと理由を保存する", async () => {
    const failure = new Error("body aborted");
    const body = new ReadableStream({ start: (controller) => controller.error(failure) });
    const { outcome, exchanges } = await configure([new Response(body, { status: 502 })]);

    expect(outcome).toBe(failure);
    expect(exchanges).toMatchObject([
      { responseStatus: 502, responseText: null, error: "body aborted" },
    ]);
  });

  test("停止の指示を X への要求へ渡す", async () => {
    const controller = new AbortController();
    const { outcome } = await configure(
      [
        (init) => {
          controller.abort();
          throw new Error(`aborted=${init.signal?.aborted}`);
        },
      ],
      controller.signal,
    );

    expect(outcome).toEqual(new Error("aborted=true"));
  });
});

const SYNC_INTERVAL_MS = 60_000;

/** 本物の鍵の生成は別スレッドで動くので、偽の時計を進める間に終わるとは限らない。 */
const PUSH_KEYS = { privateKeyJwk: {}, publicKey: "p256dh", authSecret: "secret" };

/** 投稿を含まない、成功した取得の応答。 */
const EMPTY_TIMELINE = {
  data: { user: { result: { timeline: { timeline: { instructions: [] } } } } },
};

interface Supervised {
  context: TestContext;
  supervisor: ReceiverSupervisor;
  /** 動いている AutoPush の受信。受信のループ 1 本につき 1 つある。 */
  listening: string[];
  /** 取得した受信アカウントの csrfToken と監視対象の組。古い順。 */
  polls: Array<{ csrfToken: string; handle: string }>;
  /** 取得の応答の状態コードを、その csrfToken の分だけ変える。最初の取得は 200 で済んでいる。 */
  respondWith: (status: number, csrfToken?: string) => void;
  /** 次からの取得に応答を返さずに止める。戻り値を呼ぶと、止めた応答を返す。 */
  holdResponses: () => () => void;
  /** 動いている AutoPush の受信を、サーバーが新しい UAID を返したことにして切る。購読の取り直しが始まる。 */
  changeUaid: () => void;
  /** AutoPush の購読の取り直し。使うテストが応答を決める。 */
  register: Mock<typeof autopush.registerAutopush>;
  /** その csrfToken での取得の回数がこの数になるまで時刻を進める。最後の取得は、応答の処理が済んだとは限らない。 */
  advanceToPoll: (count: number, csrfToken?: string) => Promise<void>;
}

/** 条件が成り立つまで時刻を進める。 */
async function advanceUntil(condition: () => boolean): Promise<void> {
  for (let second = 0; !condition() && second < 3_600; second += 1) await advanceTimers(1_000);
  expect(condition()).toBe(true);
}

/** 購読を登録済みで、すべての監視対象を設定済みの受信アカウントを足す。 */
function addReadyReceiver(context: TestContext, label: string, csrfToken: string): void {
  const { id } = context.receivers.add(label, { authToken: "auth", csrfToken });
  context.receivers.savePushSubscription(
    context.receivers.getById(id)!,
    { uaid: "uaid", channelId: "channel", endpoint: "https://push.example/1" },
    { privateKeyJwk: {}, publicKey: "p256dh", authSecret: "secret" },
  );
  context.receivers.markPushRegistered(context.receivers.getById(id)!, "2026-09-05T00:00:00.000Z");
  for (const target of context.targets.listEnabled()) {
    context.targets.markReceiverConfigured(context.receivers.getById(id)!, target.id);
  }
}

/**
 * 既定では受信アカウント 1 つと監視対象 1 つで監督を動かし、外との通信は偽物に差し替える。
 * 監督は通信の失敗を記録して動き続けるので、予定に無い通信は、最後にまとめて確認する。
 */
async function supervise(
  run: (supervised: Supervised) => Promise<void>,
  sendAlert: (message: string) => Promise<void> = async () => undefined,
  prepare: (context: TestContext) => void = (context) => {
    addTarget(context);
    addReadyReceiver(context, "receiver-a", "csrf");
  },
): Promise<void> {
  jest.useFakeTimers();
  const context = createTestContext();
  prepare(context);

  const listening: string[] = [];
  const polls: Supervised["polls"] = [];
  const statuses = new Map<string, number>();
  const unexpected: string[] = [];
  const gates: Array<PromiseWithResolvers<void>> = [];
  const disconnects: Array<(error: Error) => void> = [];
  const register = spyOn(autopush, "registerAutopush").mockImplementation(async () => {
    unexpected.push("registerAutopush");
    throw new Error("予定に無い登録");
  });
  const spies = [
    register,
    spyOn(autopush, "listenAutopush").mockImplementation(async (session, _onMessage, signal) => {
      listening.push(session.uaid);
      try {
        await new Promise((resolve, reject) => {
          signal?.addEventListener("abort", resolve, { once: true });
          disconnects.push(reject);
        });
      } finally {
        listening.pop();
      }
    }),
    spyOn(InternalGraphqlConfigurationProvider.prototype, "get").mockResolvedValue({
      operations: {
        UserTweetsAndReplies: { queryId: "query", features: {} },
        TweetResultByRestId: { queryId: "lookup", features: {} },
      },
      pairs: [{ verification: "AQID", animationKey: "k" }],
    }),
    // 本物は別スレッドでハッシュを計算するので、偽の時計を進める間に終わるとは限らない。
    spyOn(clientTransactionId, "generateClientTransactionId").mockResolvedValue("transaction"),
    spyOn(globalThis, "fetch").mockImplementation((async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = input instanceof Request ? input.url : String(input);
      const headers = new Headers(init?.headers);
      const csrfToken = headers.get("x-csrf-token");
      const handle = /^https:\/\/x\.com\/(\w+)\/with_replies$/.exec(
        headers.get("referer") ?? "",
      )?.[1];
      if (
        !url.startsWith("https://x.com/i/api/graphql/query/UserTweetsAndReplies?") ||
        csrfToken === null ||
        handle === undefined
      ) {
        unexpected.push(url);
        throw new Error("予定に無い要求");
      }
      polls.push({ csrfToken, handle });
      const status = statuses.get(csrfToken) ?? 200;
      await gates.at(-1)?.promise;
      return Response.json(EMPTY_TIMELINE, { status });
    }) as typeof fetch),
  ];
  const supervisor = new ReceiverSupervisor({
    ...context,
    delivery: null,
    internalGraphqlConfiguration: new InternalGraphqlConfigurationProvider(() => {}),
    internalPollEnabled: true,
    alerts: { sendAlert },
  });
  const controller = new AbortController();
  const running = supervisor.run(controller.signal);
  try {
    await advanceUntil(() => polls.length > 0);
    await run({
      context,
      supervisor,
      listening,
      polls,
      respondWith: (status, csrfToken = "csrf") => {
        statuses.set(csrfToken, status);
      },
      holdResponses: () => {
        const gate = Promise.withResolvers<void>();
        gates.push(gate);
        return gate.resolve;
      },
      changeUaid: () => disconnects.at(-1)?.(new autopush.AutopushUaidChangedError("new-uaid")),
      register,
      advanceToPoll: async (count, csrfToken = "csrf") => {
        const polled = () => polls.filter((poll) => poll.csrfToken === csrfToken).length;
        await advanceUntil(() => polled() >= count);
        expect(polled()).toBe(count);
      },
    });
    expect(unexpected).toEqual([]);
  } finally {
    controller.abort();
    for (const gate of gates) gate.resolve();
    await running;
    for (const spy of spies) spy.mockRestore();
    context.db.close();
  }
}

describe("受信アカウントの変更の反映", () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  test("認証情報を更新したら、受信のループを新しい認証情報の 1 本に入れ替える", async () => {
    await supervise(
      async ({ context, supervisor, listening, polls, advanceToPoll, holdResponses }) => {
        const polledWithNext = () => polls.some(({ csrfToken }) => csrfToken === "next");
        await advanceTimers(SYNC_INTERVAL_MS + 1_000);
        expect(listening).toEqual(["uaid"]);
        expect(new Set(polls.map(({ csrfToken }) => csrfToken))).toEqual(new Set(["csrf"]));

        const release = holdResponses();
        await advanceToPoll(polls.length + 1);
        context.receivers.updateCredentials("receiver-a", { authToken: "auth", csrfToken: "next" });
        await advanceUntil(() => listening.length === 0 || polledWithNext());
        await advanceTimers(SYNC_INTERVAL_MS + 1_000);
        expect(polledWithNext()).toBe(false);

        // 次の周期まではまだ間があるので、周期を待つと間に合わない。
        const releasedAtMs = Date.now();
        release();
        await advanceToPoll(1, "next");
        expect(Date.now() - releasedAtMs).toBeLessThan(SYNC_INTERVAL_MS / 2);
        expect(listening).toEqual(["uaid"]);
        expect(supervisor.statuses()).toHaveLength(1);
      },
    );
  });

  test("受信アカウントを無効にしたら、受信のループを止める", async () => {
    await supervise(async ({ context, supervisor, listening }) => {
      context.receivers.setEnabled("receiver-a", false);
      await advanceUntil(() => listening.length === 0);
      await advanceTimers(SYNC_INTERVAL_MS + 1_000);

      expect(listening).toEqual([]);
      expect(supervisor.statuses()).toEqual([]);
    });
  });
});

describe("認証の切れた受信アカウントの担当", () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  test("取得を拒否され続けた受信アカウントの監視対象は、残りの受信アカウントが取得し始める", async () => {
    const handles = ["one", "two", "three", "four", "five", "six"];
    const labels = ["a", "b", "c"];
    await supervise(
      async ({ polls, respondWith }) => {
        const polledHandles = async (): Promise<Record<string, string[]>> => {
          polls.length = 0;
          await advanceTimers(30 * 60_000);
          return Object.fromEntries(
            labels.map((csrfToken) => [
              csrfToken,
              handles.filter((handle) =>
                polls.some((poll) => poll.csrfToken === csrfToken && poll.handle === handle),
              ),
            ]),
          );
        };
        // 起動した直後は、受信アカウントが出そろう前の分け方で取得する。
        await advanceTimers(60_000);
        const before = await polledHandles();
        // どの対象も 3 つのうち 2 つが担当するので、担当の最も少ない受信アカウントは必ず全対象を持たない。
        // その足りない対象は残りの 2 つがどちらも持つので、どちらが拒否されても、足りない側が引き継ぐ。
        const [taking, refused, other] = labels.toSorted(
          (left, right) => before[left]!.length - before[right]!.length,
        ) as [string, string, string];
        expect(before[taking]!.length).toBeLessThan(handles.length);

        respondWith(401, refused);
        await advanceTimers(30 * 60_000);

        const after = await polledHandles();
        expect(after[taking]).toEqual(handles);
        expect(after[refused]).toEqual(before[refused]);
        expect(after[other]).toEqual(handles);
      },
      undefined,
      (context) => {
        for (const handle of handles) addTarget(context, { handle });
        for (const label of labels) addReadyReceiver(context, label, label);
      },
    );
  });
});

describe("受信アカウントの購読の取り直し", () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  test("取り直しに失敗したら、5 分空けるまで次の接続も取り直しもしない", async () => {
    await supervise(async ({ listening, changeUaid, register }) => {
      const keys = spyOn(webPushKeys, "generateWebPushKeys").mockResolvedValue(PUSH_KEYS);
      register.mockRejectedValue(new Error("AutoPush down"));
      try {
        changeUaid();
        await advanceTimers(5 * 60_000 - 1_000);
        expect(register).toHaveBeenCalledTimes(1);
        expect(listening).toEqual([]);

        await advanceTimers(2_000);
        expect(listening).toEqual(["uaid"]);
      } finally {
        keys.mockRestore();
      }
    });
  });

  test("取り直した購読の登録を X へ出さなければ、認証が回復したことにしない", async () => {
    const alerts: string[] = [];
    await supervise(
      async ({ context, listening, respondWith, changeUaid, register }) => {
        respondWith(401);
        await advanceUntil(() => alerts.length > 0);
        // 同じ DB を開いた別のプロセスが、購読の保存の直後に登録済みにした状態。このプロセスは X へ要求を出さない。
        context.db.run(`CREATE TRIGGER registered_elsewhere AFTER UPDATE OF push_uaid ON receivers
          BEGIN UPDATE receivers SET push_registered_at = '2026-09-05T00:00:00.000Z' WHERE id = NEW.id; END`);
        const keys = spyOn(webPushKeys, "generateWebPushKeys").mockResolvedValue(PUSH_KEYS);
        register.mockResolvedValue({
          uaid: "next-uaid",
          channelId: "channel",
          endpoint: "https://push.example/2",
        });
        try {
          changeUaid();
          await advanceUntil(() => listening.includes("next-uaid"));
          expect(alerts).toEqual([expect.stringContaining("認証が切れている")]);
        } finally {
          keys.mockRestore();
        }
      },
      async (message) => {
        alerts.push(message);
      },
    );
  });
});

describe("受信アカウントの認証切れの通知", () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  test("取得が 3 回続けて拒否されたら 1 回だけ知らせ、取得できたら回復を知らせる", async () => {
    const alerts: string[] = [];
    await supervise(
      async ({ polls, respondWith, advanceToPoll }) => {
        respondWith(401);
        await advanceUntil(() => alerts.length > 0);
        expect(polls).toHaveLength(4);
        expect(alerts).toEqual([expect.stringContaining("認証が切れている")]);
        await advanceToPoll(6);
        expect(alerts).toHaveLength(1);

        respondWith(200);
        await advanceUntil(() => alerts.length > 1);
        expect(polls).toHaveLength(7);
        expect(alerts.slice(1)).toEqual([expect.stringContaining("回復した")]);
      },
      async (message) => {
        alerts.push(message);
      },
    );
  });

  test("通知を送れなければ 5 分空けて送り直し、送り直す間に回復していたら続けて回復を知らせる", async () => {
    const attempts: Array<{ message: string; atMs: number }> = [];
    const accepted = Promise.withResolvers<void>();
    await supervise(
      async ({ polls, respondWith, advanceToPoll }) => {
        respondWith(401);
        await advanceUntil(() => attempts.length > 0);
        expect(polls).toHaveLength(4);
        await advanceUntil(() => attempts.length > 1);
        expect(attempts[1]?.message).toContain("認証が切れている");
        const waitedMs = attempts[1]!.atMs - attempts[0]!.atMs;
        expect(waitedMs).toBeGreaterThanOrEqual(5 * 60_000);
        // 送り直すのは、5 分が過ぎた後の最初の取得のときである。
        expect(waitedMs).toBeLessThan(11 * 60_000);

        respondWith(200);
        // 2 回目の取得が始まれば、1 回目の応答の処理は済んでいる。
        await advanceToPoll(polls.length + 2);
        expect(attempts).toHaveLength(2);
        const polled = polls.length;
        accepted.resolve();
        await advanceUntil(() => attempts.length > 2);
        expect(polls).toHaveLength(polled);
        expect(attempts.slice(2).map(({ message }) => message)).toEqual([
          expect.stringContaining("回復した"),
        ]);
      },
      async (message) => {
        attempts.push({ message, atMs: Date.now() });
        if (attempts.length === 1) throw new Error("Discord down");
        if (attempts.length === 2) await accepted.promise;
      },
    );
  });

  test("受信アカウントを削除して同じ名前で登録し直したら、前の連続失敗を引き継がない", async () => {
    const alerts: string[] = [];
    await supervise(
      async ({ context, polls, respondWith, advanceToPoll }) => {
        respondWith(401);
        await advanceToPoll(3);
        // 入れ替わるまでに 3 回目の拒否があると、前の受信アカウントの通知が出る。
        respondWith(500);
        // 次の取得が始まれば、2 回目の拒否の処理は済んでいる。
        await advanceToPoll(4);
        respondWith(401, "next");
        context.receivers.remove("receiver-a");
        addReadyReceiver(context, "receiver-a", "next");

        await advanceUntil(() => alerts.length > 0);
        expect(polls.filter(({ csrfToken }) => csrfToken === "next")).toHaveLength(3);
        expect(alerts).toEqual([expect.stringContaining("認証が切れている")]);
      },
      async (message) => {
        alerts.push(message);
      },
      (context) => {
        addTarget(context);
        addReadyReceiver(context, "receiver-a", "csrf");
        // 登録し直した行と作成時刻が必ず違うようにする。時刻は SQLite が付けるので、偽の時計では進まない。
        context.db.query("UPDATE receivers SET created_at = '2026-09-01T00:00:00.000Z'").run();
      },
    );
  });
});
