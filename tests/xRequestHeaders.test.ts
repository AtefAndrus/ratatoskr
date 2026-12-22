import { describe, expect, test } from "bun:test";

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

function recordingFetch(seen: Array<{ url: string; init: RequestInit }>): typeof fetch {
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

function headersOf(request: { init: RequestInit } | undefined): Record<string, string> {
  return Object.fromEntries(new Headers(request?.init.headers).entries());
}

describe("X への要求ヘッダー", () => {
  test("内部 GraphQL は Accept、投稿ごとの Referer、transaction ID を加える", async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const client = new XInternalGraphqlClient(
      credentials,
      {
        operations: {
          UserTweetsAndReplies: { queryId: "query", features: {} },
          TweetResultByRestId: { queryId: "lookup", features: {} },
        },
        pairs: [{ verification: "AQID", animationKey: "k" }],
      },
      recordingFetch(seen),
    );

    await client.fetchUserTweetsAndReplies({ userId: "42", handle: "example" });
    await client.fetchTweetResult("123");

    expect(seen.map(headersOf)).toEqual(
      ["https://x.com/example/with_replies", "https://x.com/i/web/status/123"].map((referer) => ({
        ...SESSION_HEADERS,
        accept: "application/json",
        referer,
        "x-client-transaction-id": expect.any(String),
      })),
    );
  });

  test("監視対象の設定は、本文のある要求にだけ Content-Type を加える", async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];

    await configureTargetNotifications(credentials, "example", recordingFetch(seen));

    const form = { ...SESSION_HEADERS, "content-type": "application/x-www-form-urlencoded" };
    expect(seen.map(headersOf)).toEqual([SESSION_HEADERS, form, form, SESSION_HEADERS]);
  });

  test("Web Push の登録は JSON の Content-Type を加える", async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];

    await registerXPushSubscription(credentials, session, keys, recordingFetch(seen));

    expect(seen.map(headersOf)).toEqual([
      { ...SESSION_HEADERS, "content-type": "application/json" },
    ]);
  });
});

describe("X への要求の停止", () => {
  for (const [name, send] of [
    [
      "監視対象の設定",
      (fetchImplementation: typeof fetch, signal?: AbortSignal) =>
        configureTargetNotifications(credentials, "example", fetchImplementation, signal),
    ],
    [
      "Web Push の登録",
      (fetchImplementation: typeof fetch, signal?: AbortSignal) =>
        registerXPushSubscription(credentials, session, keys, fetchImplementation, signal),
    ],
  ] as const) {
    test(`${name}は呼び出し側の停止指示を要求へ伝え、指示が無くても時間切れを付ける`, async () => {
      const seen: Array<{ url: string; init: RequestInit }> = [];
      const controller = new AbortController();

      await send(recordingFetch(seen), controller.signal);
      const withCaller = seen[0]!.init.signal!;
      expect(withCaller.aborted).toBe(false);
      controller.abort();
      expect(withCaller.aborted).toBe(true);

      seen.length = 0;
      await send(recordingFetch(seen));
      expect(seen[0]!.init.signal).toBeInstanceOf(AbortSignal);
    });
  }
});
