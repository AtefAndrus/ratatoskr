import { describe, expect, spyOn, test } from "bun:test";

import { ReceiverSupervisor } from "../src/services/receiverSupervisor";
import { InternalGraphqlConfigurationProvider } from "../src/x/internalGraphqlConfiguration";
import { addReceiver, createTestContext, type TestContext } from "./helpers/database";

const SUMMARY = '{"receiver":"receiver-a","handle":"example"}';

function userResponse(enabled: boolean): string {
  return JSON.stringify({
    data: {
      user: {
        result: {
          rest_id: "42",
          core: { screen_name: "example", name: "Example Account" },
          relationship_perspectives: { following: enabled },
          legacy: { notifications: enabled, want_retweets: enabled },
        },
      },
    },
  });
}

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
      .configureTarget(receiver, "example", signal)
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
      new Response(userResponse(false)),
      new Response("followed"),
      new Response("updated"),
      new Response(userResponse(true)),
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
      ["GET", expect.stringContaining("/UserByScreenName"), userResponse(false)],
      ["POST", "/i/api/1.1/friendships/create.json", "followed"],
      ["POST", "/i/api/1.1/friendships/update.json", "updated"],
      ["GET", expect.stringContaining("/UserByScreenName"), userResponse(true)],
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
      new Response(userResponse(false)),
      new Response("denied", { status: 403 }),
    ]);

    const message =
      "X非公開APIの呼び出しが失敗しました: POST /i/api/1.1/friendships/create.json HTTP 403";
    expect(outcome).toEqual(new Error(message));
    expect(exchanges).toMatchObject([
      { method: "GET", responseStatus: 200, responseText: userResponse(false), error: null },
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
