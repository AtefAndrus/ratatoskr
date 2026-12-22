import { describe, expect, spyOn, test } from "bun:test";

import { XInternalGraphqlClient } from "../src/x/internalGraphql";
import { registerXPushSubscription } from "../src/x/pushRegistration";
import { configureTargetNotifications } from "../src/x/targetNotifications";

const credentials = { authToken: "auth", csrfToken: "csrf", bearerToken: "Bearer web-bearer" };
const session = { uaid: "uaid", channelId: "channel", endpoint: "https://push.example/1" };
const keys = { privateKeyJwk: {}, publicKey: "p256dh", authSecret: "secret" };

const SESSION_HEADERS = {
  authorization: "Bearer web-bearer",
  cookie: "auth_token=auth; ct0=csrf",
  origin: "https://x.com",
  referer: "https://x.com/",
  "x-csrf-token": "csrf",
  "x-twitter-active-user": "yes",
  "x-twitter-auth-type": "OAuth2Session",
  "x-twitter-client-language": "ja",
};

interface SeenRequest {
  url: string;
  init: RequestInit;
}

function recordingFetch(seen: SeenRequest[]): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, init: init! });
    if (!url.includes("UserByScreenName")) return Response.json({});
    // 1 回目の照会だけ未設定と答え、フォローと通知の変更要求も出させる。
    const configured = seen.length > 1;
    return Response.json({
      data: {
        user: {
          result: {
            rest_id: "42",
            core: { screen_name: "example", name: "Example" },
            relationship_perspectives: { following: configured },
            legacy: { notifications: configured, want_retweets: configured },
          },
        },
      },
    });
  }) as typeof fetch;
}

function graphqlClient(fetchImplementation: typeof fetch): XInternalGraphqlClient {
  return new XInternalGraphqlClient(
    credentials,
    {
      operations: {
        UserTweetsAndReplies: { queryId: "query", features: {} },
        TweetResultByRestId: { queryId: "lookup", features: {} },
      },
      pairs: [{ verification: "AQID", animationKey: "k" }],
    },
    fetchImplementation,
  );
}

function headersOf(request: { init: RequestInit } | undefined): Record<string, string> {
  return Object.fromEntries(new Headers(request?.init.headers).entries());
}

describe("X への要求ヘッダー", () => {
  test("内部 GraphQL は Accept、投稿ごとの Referer、transaction ID を加える", async () => {
    const seen: SeenRequest[] = [];
    const client = graphqlClient(recordingFetch(seen));

    await client.fetchUserTweetsAndReplies({ userId: "42", handle: "example" });
    await client.fetchTweetResult("123");

    expect(seen.map(headersOf)).toEqual(
      ["https://x.com/example/with_replies", "https://x.com/i/web/status/123"].map((referer) => ({
        ...SESSION_HEADERS,
        accept: "application/json",
        referer,
        "x-client-transaction-id": expect.stringMatching(/^[A-Za-z0-9+/]+$/),
      })),
    );
  });

  test("監視対象の設定は、本文のある要求にだけ Content-Type を加える", async () => {
    const seen: SeenRequest[] = [];

    await configureTargetNotifications(credentials, "example", () => {}, recordingFetch(seen));

    const form = { ...SESSION_HEADERS, "content-type": "application/x-www-form-urlencoded" };
    expect(seen.map(headersOf)).toEqual([SESSION_HEADERS, form, form, SESSION_HEADERS]);
  });

  test("Web Push の登録は JSON の Content-Type を加える", async () => {
    const seen: SeenRequest[] = [];

    await registerXPushSubscription(credentials, session, keys, recordingFetch(seen));

    expect(seen.map(headersOf)).toEqual([
      { ...SESSION_HEADERS, "content-type": "application/json" },
    ]);
  });
});

describe("X への要求の時間切れと停止", () => {
  const requests: Array<{
    name: string;
    count: number;
    stoppable: boolean;
    send: (fetchImplementation: typeof fetch, signal?: AbortSignal) => Promise<unknown>;
  }> = [
    {
      name: "内部 GraphQL",
      count: 2,
      stoppable: false,
      send: async (fetchImplementation) => {
        const client = graphqlClient(fetchImplementation);
        await client.fetchUserTweetsAndReplies({ userId: "42", handle: "example" });
        await client.fetchTweetResult("123");
      },
    },
    {
      name: "監視対象の設定",
      count: 4,
      stoppable: true,
      send: (fetchImplementation, signal) =>
        configureTargetNotifications(credentials, "example", () => {}, fetchImplementation, signal),
    },
    {
      name: "Web Push の登録",
      count: 1,
      stoppable: true,
      send: (fetchImplementation, signal) =>
        registerXPushSubscription(credentials, session, keys, fetchImplementation, signal),
    },
  ];

  for (const { name, count, stoppable, send } of requests) {
    test(`${name}は、要求を送るたびに 20 秒の時間切れを作り、それで止まる`, async () => {
      const timeoutSpy = spyOn(AbortSignal, "timeout");
      try {
        for (const caller of stoppable ? [undefined, new AbortController().signal] : [undefined]) {
          const timeouts: AbortController[] = [];
          timeoutSpy.mockImplementation(() => {
            const timeout = new AbortController();
            timeouts.push(timeout);
            return timeout.signal;
          });
          const seen: SeenRequest[] = [];
          const record = recordingFetch(seen);
          const timeoutsAtSend: number[] = [];

          await send(
            (async (input: string | URL | Request, init?: RequestInit) => {
              timeoutsAtSend.push(timeouts.length);
              return await record(input, init);
            }) as typeof fetch,
            caller,
          );

          // 時間切れを使い回したり先にまとめて作ったりすると、後の要求ほど短い時間で止まる。
          expect(timeoutsAtSend).toEqual(Array.from({ length: count }, (_, index) => index + 1));
          expect(seen.map((request) => request.init.signal?.aborted)).toEqual(
            Array.from({ length: count }, () => false),
          );
          for (const [index, timeout] of timeouts.entries()) {
            timeout.abort();
            expect(seen.map((request) => request.init.signal?.aborted)).toEqual(
              Array.from({ length: count }, (_, request) => request <= index),
            );
          }
        }
        expect(timeoutSpy.mock.calls).toEqual(
          Array.from({ length: count * (stoppable ? 2 : 1) }, () => [20_000]),
        );
      } finally {
        timeoutSpy.mockRestore();
      }
    });

    if (!stoppable) continue;
    test(`${name}は、どの要求も呼び出し側の停止指示で止まる`, async () => {
      const seen: SeenRequest[] = [];
      const controller = new AbortController();

      await send(recordingFetch(seen), controller.signal);
      controller.abort();

      expect(seen.map((request) => request.init.signal?.aborted)).toEqual(
        Array.from({ length: count }, () => true),
      );
    });
  }
});
