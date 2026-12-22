import { describe, expect, spyOn, test } from "bun:test";

import { ReceiverSupervisor } from "../src/services/receiverSupervisor";
import { InternalGraphqlConfigurationProvider } from "../src/x/internalGraphql";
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

/** 応答を順に返す fetch に差し替えて監視対象を設定し、保存されたやり取りを古い順に返す。 */
async function configure(
  responses: Array<Response | Error>,
): Promise<{ outcome: unknown; exchanges: ReturnType<TestContext["exchanges"]["listRecent"]> }> {
  const context = createTestContext();
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async () => {
    const next = responses.shift();
    if (next === undefined) throw new Error("予定に無い要求");
    if (next instanceof Error) throw next;
    return next;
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
      .configureTarget(receiver, "example")
      .catch((error: unknown) => error);
    return {
      outcome,
      exchanges: context.exchanges.listRecent(10, "x_target_notifications").toReversed(),
    };
  } finally {
    fetchSpy.mockRestore();
    context.db.close();
  }
}

describe("監視対象の設定で X とやり取りした記録", () => {
  test("成功した設定は、すべての応答を順に保存する", async () => {
    const { outcome, exchanges } = await configure([
      new Response(userResponse(false)),
      new Response("followed"),
      new Response("updated"),
      new Response(userResponse(true)),
    ]);

    expect(outcome).toMatchObject({ userId: "42", handle: "example" });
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
    const { outcome, exchanges } = await configure([new Error("connection reset")]);

    expect(outcome).toEqual(new Error("connection reset"));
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

    expect(outcome).toBeInstanceOf(Error);
    expect(exchanges).toMatchObject([{ responseStatus: 200, responseText: "<html>", error: null }]);
  });
});
