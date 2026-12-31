import { describe, expect, test } from "bun:test";

import {
  generateClientTransactionId,
  parseTransactionPairs,
  recoverTransactionVerification,
} from "../src/x/clientTransactionId";
import { XInternalGraphqlClient } from "../src/x/internalGraphql";
import { InternalGraphqlConfigurationProvider } from "../src/x/internalGraphqlConfiguration";
import { classifyTweetResult, extractTimelinePage } from "../src/x/internalPosts";

describe("X 内部 GraphQL", () => {
  test("timeline 直下の通常投稿・返信・引用・リポストを抽出する", () => {
    const payload = {
      data: {
        user: {
          result: {
            timeline: {
              timeline: {
                instructions: [
                  {
                    entries: [
                      entry("tweet-1", tweet("1", {})),
                      entry("tweet-2", tweet("2", { in_reply_to_status_id_str: "10" })),
                      entry(
                        "tweet-3",
                        tweet(
                          "3",
                          { is_quote_status: true },
                          {
                            quoted_status_result: { result: tweet("30", {}).tweet_results.result },
                          },
                        ),
                      ),
                      entry(
                        "tweet-4",
                        tweet(
                          "4",
                          {
                            retweeted_status_result: {
                              result: {
                                rest_id: "40",
                                core: {
                                  user_results: {
                                    result: {
                                      core: { screen_name: "Origin_User", name: "元投稿の作者" },
                                    },
                                  },
                                },
                              },
                            },
                            is_quote_status: true,
                          },
                          {
                            quoted_status_result: { result: tweet("41", {}).tweet_results.result },
                          },
                        ),
                      ),
                    ],
                  },
                ],
              },
            },
          },
        },
      },
    };

    const posts = extractTimelinePage(payload).posts;

    expect(
      posts.map((post) => ({
        id: post.postId,
        types: post.types,
        references: post.referencedPostIds,
      })),
    ).toEqual([
      { id: "1", types: ["original"], references: [] },
      { id: "2", types: ["reply"], references: ["10"] },
      { id: "3", types: ["quote"], references: ["30"] },
      { id: "4", types: ["repost"], references: ["40"] },
    ]);
    expect(posts.every((post) => post.authorHandle === "example")).toBe(true);
    // リポストでも元投稿の投稿者ではなく、リポストした側の表示名を読む。
    expect(posts.every((post) => post.authorDisplayName === "例の表示名")).toBe(true);
    expect(posts.map((post) => post.referencedAuthorHandle)).toEqual([
      null,
      null,
      null,
      "origin_user",
    ]);
    expect(posts.every((post) => post.createdAt === "2026-09-03T00:00:00.000Z")).toBe(true);
  });

  test("投稿者の表示名は core.name を優先し、無ければ legacy.name を読む", () => {
    expect(
      classifyTweetResult(tweetByUser({ core: { name: "新" }, legacy: { name: "旧" } }))
        ?.authorDisplayName,
    ).toBe("新");
    expect(classifyTweetResult(tweetByUser({ legacy: { name: "旧" } }))?.authorDisplayName).toBe(
      "旧",
    );
    expect(classifyTweetResult(tweetByUser({}))?.authorDisplayName).toBeNull();
  });

  test("投稿者のハンドルは core.screen_name を優先し、無ければ legacy.screen_name を読む", () => {
    expect(
      classifyTweetResult(
        tweetByUser({ core: { screen_name: "New" }, legacy: { screen_name: "Old" } }),
      )?.authorHandle,
    ).toBe("new");
    expect(classifyTweetResult(tweetByUser({ legacy: { screen_name: "Old" } }))?.authorHandle).toBe(
      "old",
    );
    expect(classifyTweetResult(tweetByUser({}))?.authorHandle).toBeNull();
  });

  test("Bottomカーソルを抽出し、固定投稿を重なり判定と投稿枠から外す", () => {
    const payload = {
      data: {
        user: {
          result: {
            timeline: {
              timeline: {
                instructions: [
                  {
                    type: "TimelinePinEntry",
                    entry: entry("tweet-9", tweet("9", {})),
                  },
                  {
                    type: "TimelineAddEntries",
                    entries: [
                      entry("tweet-2", tweet("2", {})),
                      {
                        entryId: "profile-conversation-1",
                        content: {
                          items: [
                            {
                              entryId: "profile-conversation-1-tweet-1",
                              item: { itemContent: tweet("1", {}) },
                            },
                            {
                              entryId: "profile-conversation-1-tweet-0",
                              item: { itemContent: tweet("0", {}) },
                            },
                          ],
                        },
                      },
                      {
                        entryId: "cursor-bottom",
                        content: { cursorType: "Bottom", value: "cursor-2" },
                      },
                    ],
                  },
                ],
              },
            },
          },
        },
      },
    };

    expect(extractTimelinePage(payload)).toMatchObject({
      bottomCursor: "cursor-2",
      regularPostIds: ["2"],
      unpinnedPostIds: ["2", "1", "0"],
      entryPostIds: [["2"], ["1", "0"]],
      hasUnknownEntries: false,
    });
    expect(extractTimelinePage(payload).posts.map((post) => post.postId)).toEqual([
      "9",
      "2",
      "1",
      "0",
    ]);
  });

  test("投稿枠を本文ではなくentryIdから数え、判別できないエントリや命令を知らせる", () => {
    const cursors = [
      { entryId: "cursor-top-1", content: { cursorType: "Top", value: "top" } },
      { entryId: "cursor-bottom-1", content: { cursorType: "Bottom", value: "bottom" } },
    ];
    const pin = { type: "TimelinePinEntry", entry: entry("tweet-9", tweet("9", {})) };

    expect(
      timelinePage([
        { type: "TimelineClearCache" },
        pin,
        { type: "TimelineAddEntries", entries: cursors },
      ]),
    ).toMatchObject({ unpinnedPostIds: [], hasUnknownEntries: false, bottomCursor: "bottom" });
    expect(
      timelinePage([
        pin,
        {
          type: "TimelineAddEntries",
          entries: [
            entry("tweet-124", { tweet_results: {} }),
            {
              entryId: "profile-conversation-2",
              content: {
                items: [
                  {
                    entryId: "profile-conversation-2-tweet-123",
                    item: { itemContent: { itemType: "TimelineTombstone", tombstoneInfo: {} } },
                  },
                ],
              },
            },
            {
              entryId: "who-to-follow-1",
              content: {
                items: [{ entryId: "who-to-follow-1-user-1", item: { itemContent: {} } }],
              },
            },
            ...cursors,
          ],
        },
        {
          type: "TimelineAddToModule",
          moduleEntryId: "profile-conversation-2",
          moduleItems: [{ entryId: "profile-conversation-2-tweet-125", item: { itemContent: {} } }],
        },
      ]),
    ).toMatchObject({
      unpinnedPostIds: ["124", "123", "125"],
      entryPostIds: [["124"], ["123"]],
      hasUnknownEntries: false,
    });
    expect(
      timelinePage([
        pin,
        { type: "TimelineAddEntries", entries: [{ entryId: "promoted-1", content: {} }] },
      ]),
    ).toMatchObject({ unpinnedPostIds: [], hasUnknownEntries: true });
    expect(
      timelinePage([pin, { type: "TimelineTerminateTimeline", direction: "Bottom" }]),
    ).toMatchObject({ unpinnedPostIds: [], hasUnknownEntries: true });
  });

  test("API errors、タイムライン欠落、不正なBottomカーソルを拒否する", () => {
    expect(() => extractTimelinePage({ errors: [{ code: 88, message: "Rate limit" }] })).toThrow(
      "88: Rate limit",
    );
    expect(() => extractTimelinePage({ data: {} })).toThrow("正常なタイムライン構造");
    expect(() =>
      extractTimelinePage({
        data: {
          user: {
            result: {
              timeline: {
                timeline: {
                  instructions: [
                    {
                      entries: [
                        { entryId: "cursor-bottom", content: { cursorType: "Bottom", value: 42 } },
                      ],
                    },
                  ],
                },
              },
            },
          },
        },
      }),
    ).toThrow("Bottomカーソルの値が不正");
  });

  test("verification が空の pair は除き、使える pair が無ければ一覧を拒否する", () => {
    const usable = { verification: Buffer.from([1, 2, 3]).toString("base64"), animationKey: "a" };
    expect(
      parseTransactionPairs([
        { verification: "", animationKey: "b" },
        usable,
        { verification: "====", animationKey: "c" },
      ]),
    ).toEqual([usable]);
    expect(() => parseTransactionPairs([{ verification: "", animationKey: "b" }])).toThrow(
      "使える transaction pair がありません",
    );
  });

  test("transaction ID を決定的な入力から生成できる", async () => {
    const pair = parseTransactionPairs([
      { verification: Buffer.from([1, 2, 3, 4]).toString("base64"), animationKey: "abc" },
    ])[0]!;

    const value = await generateClientTransactionId(
      "GET",
      "/i/api/graphql/id/UserTweetsAndReplies",
      pair,
      new Date("2026-09-03T00:00:00.000Z"),
      7,
    );

    expect(value).toBe("BwYFBAMXUk4B/9fLjDJNZcuDA0/XlbfnLwQ");
  });

  test("transaction ID からマスク値にかかわらずパディング付きの verification を復元する", async () => {
    const verification = Buffer.from([1, 2, 3, 4]).toString("base64");
    for (const mask of [0, 7, 128, 255]) {
      const id = await generateClientTransactionId(
        "GET",
        "/test",
        { verification, animationKey: "test" },
        new Date("2026-09-03T00:00:00.000Z"),
        mask,
      );
      expect(recoverTransactionVerification(id)).toBe(verification);
      expect(recoverTransactionVerification(`${id}!`)).toBeNull();
      const invalidTrailer = Buffer.from(id, "base64");
      invalidTrailer[invalidTrailer.length - 1] = mask ^ 4;
      expect(
        recoverTransactionVerification(invalidTrailer.toString("base64").replace(/=+$/, "")),
      ).toBeNull();
    }
    expect(recoverTransactionVerification("AA")).toBeNull();
  });
  test.each(["", "../other", "a/b", "a?x", "a#b", "%2F", "a\n"])(
    "不正な query ID %j は取得失敗として扱う",
    async (invalid) => {
      let queryId: string = invalid;
      const fetchImplementation = (async (input: string | URL | Request) =>
        String(input).endsWith("API.json")
          ? Response.json({
              graphql: {
                UserTweetsAndReplies: { queryId: "abc_1-Z", features: {} },
                TweetResultByRestId: { queryId, features: {} },
              },
            })
          : Response.json([{ verification: "AQID", animationKey: "key" }])) as typeof fetch;
      const provider = new InternalGraphqlConfigurationProvider(() => {}, 0, fetchImplementation);
      await expect(provider.get()).rejects.toThrow("TweetResultByRestIdのAPI文書形式が不正です");
      queryId = "valid_1-Z";
      const valid = await provider.get();
      queryId = invalid;
      expect(await provider.get()).toBe(valid);
    },
  );

  test("設定は TTL 内で再取得せず、失敗時は前回値を使う", async () => {
    let calls = 0;
    let fail = false;
    const fetchImplementation = (async (input: string | URL | Request) => {
      calls += 1;
      if (fail) return new Response("boom", { status: 500 });
      const url = String(input);
      if (url.endsWith("API.json")) {
        return Response.json({
          graphql: {
            UserTweetsAndReplies: { queryId: "query-1", features: { flag: true } },
            TweetResultByRestId: { queryId: "lookup-1", features: {} },
          },
        });
      }
      return Response.json([{ verification: "AQID", animationKey: "key" }]);
    }) as typeof fetch;
    let nowMs = 0;
    const exchanges: string[] = [];
    const provider = new InternalGraphqlConfigurationProvider(
      (exchange) => {
        exchanges.push(exchange.source);
      },
      1_000,
      fetchImplementation,
      () => nowMs,
    );

    expect((await provider.get()).operations.UserTweetsAndReplies.queryId).toBe("query-1");
    expect((await provider.get()).operations.UserTweetsAndReplies.queryId).toBe("query-1");
    expect(calls).toBe(2);
    nowMs = 2_000;
    fail = true;
    expect((await provider.get()).operations.UserTweetsAndReplies.queryId).toBe("query-1");
    expect(calls).toBe(3);
    // 失敗のたびに取り直すと、取得元が落ちている間はすべての要求が取得を待つ
    expect((await provider.get()).operations.UserTweetsAndReplies.queryId).toBe("query-1");
    expect(calls).toBe(3);
    expect(exchanges).toEqual([
      "x_internal_api_document",
      "x_transaction_pairs",
      "x_internal_api_document",
    ]);
  });

  test("設定の取得中に重なった要求は、1 回の取得を共有する", async () => {
    const urls: string[] = [];
    const { operations, pairs } = pairConfiguration();
    const provider = new InternalGraphqlConfigurationProvider(() => undefined, 1_000, (async (
      input: string | URL | Request,
    ) => {
      urls.push(String(input));
      return Response.json(String(input).endsWith("API.json") ? { graphql: operations } : pairs);
    }) as typeof fetch);

    const [first, second] = await Promise.all([provider.get(), provider.get()]);

    expect(second).toBe(first);
    expect(urls).toHaveLength(2);
  });

  test("クライアントは設定供給関数から query ID と feature を使う", async () => {
    let requested: URL | null = null;
    const fetchImplementation = (async (input: string | URL | Request) => {
      requested = new URL(String(input));
      return new Response("{}", {
        status: 200,
        headers: {
          "x-rate-limit-limit": "50",
          "x-rate-limit-remaining": "49",
          "x-rate-limit-reset": "1700000000",
        },
      });
    }) as typeof fetch;
    const client = new XInternalGraphqlClient(
      { authToken: "a", csrfToken: "c", bearerToken: "b" },
      async () => ({
        operations: {
          UserTweetsAndReplies: { queryId: "query-2", features: { flag: false } },
          TweetResultByRestId: { queryId: "lookup-2", features: { lookup: true } },
        },
        pairs: [{ verification: "AQID", animationKey: "k" }],
      }),
      fetchImplementation,
    );

    const result = await client.fetchUserTweetsAndReplies({ userId: "42", handle: "example" });

    expect(result.queryId).toBe("query-2");
    expect(result.rateLimitRemaining).toBe(49);
    expect(result.rateLimitResetAt).toBe("2023-11-14T22:13:20.000Z");
    expect(result.posts).toEqual([]);
    expect(requested!.pathname).toBe("/i/api/graphql/query-2/UserTweetsAndReplies");
    expect(JSON.parse(requested!.searchParams.get("variables")!)).toMatchObject({ userId: "42" });
    expect(JSON.parse(requested!.searchParams.get("features")!)).toEqual({ flag: false });

    await client.fetchTweetResult("77");

    expect(requested!.pathname).toBe("/i/api/graphql/lookup-2/TweetResultByRestId");
    expect(JSON.parse(requested!.searchParams.get("variables")!)).toMatchObject({ tweetId: "77" });
    expect(JSON.parse(requested!.searchParams.get("features")!)).toEqual({ lookup: true });
  });

  test("404 を返された pair は、同じ設定を使う全クライアントで選ばず、設定が替わると戻る", async () => {
    const used: string[] = [];
    const fetchImplementation = pairRecordingFetch(used, (_operation, verification) =>
      verification === "AQID" ? 404 : 200,
    );
    let configuration = pairConfiguration();
    const first = pairClient(async () => configuration, fetchImplementation, [0]);
    const second = pairClient(async () => configuration, fetchImplementation, [0]);

    expect((await first.fetchUserTweetsAndReplies(target)).responseStatus).toBe(404);
    expect((await second.fetchUserTweetsAndReplies(target)).responseStatus).toBe(200);
    configuration = pairConfiguration();
    expect((await first.fetchUserTweetsAndReplies(target)).responseStatus).toBe(404);
    expect(used).toEqual(["AQID", "BAUG", "AQID"]);
  });

  test("404 以外の失敗では pair を外さない", async () => {
    const used: string[] = [];
    const client = pairClient(
      pairConfiguration(),
      pairRecordingFetch(used, () => 429),
      [0],
    );

    await client.fetchUserTweetsAndReplies(target);
    await client.fetchUserTweetsAndReplies(target);
    expect(used).toEqual(["AQID", "AQID"]);
  });

  test("本文を読めない 404 でも pair を外し、転送先の 404 では外さない", async () => {
    const used: string[] = [];
    const brokenBody = pairClient(
      pairConfiguration(),
      pairRecordingFetch(
        used,
        () => 200,
        (verification) =>
          verification === "AQID"
            ? new Response(
                new ReadableStream({
                  start(controller) {
                    controller.error(new Error("cut"));
                  },
                }),
                { status: 404 },
              )
            : null,
      ),
      [0],
    );
    expect((await brokenBody.fetchUserTweetsAndReplies(target)).responseStatus).toBe(404);
    await brokenBody.fetchUserTweetsAndReplies(target);

    const redirected = pairClient(
      pairConfiguration(),
      pairRecordingFetch(
        used,
        () => 200,
        () => {
          const response = new Response("{}", { status: 404 });
          Object.defineProperty(response, "redirected", { value: true });
          return response;
        },
      ),
      [0],
    );
    await redirected.fetchUserTweetsAndReplies(target);
    await redirected.fetchUserTweetsAndReplies(target);
    expect(used).toEqual(["AQID", "BAUG", "AQID", "AQID"]);
  });

  test("すべての pair が 404 を返されたら、その操作で外した pair をすべて戻す", async () => {
    // 戻した後に先頭と末尾の両方を選ばせ、どちらかを外したまま残す実装を区別する。
    for (const [lastRandom, expectedLast] of [
      [0, "AQID"],
      [0.99, "BAUG"],
    ] as const) {
      const used: string[] = [];
      const client = pairClient(
        pairConfiguration(),
        pairRecordingFetch(used, () => 404),
        [0, 0, lastRandom],
      );

      for (let index = 0; index < 3; index += 1) {
        await client.fetchUserTweetsAndReplies(target);
      }
      expect(used).toEqual(["AQID", "BAUG", expectedLast]);
    }
  });

  test("本物の設定供給を共有するクライアントのあいだで、拒否された pair を避ける", async () => {
    const used: string[] = [];
    const provider = new InternalGraphqlConfigurationProvider(() => {}, 60_000, (async (
      input: string | URL | Request,
    ) =>
      String(input).endsWith("API.json")
        ? Response.json({
            graphql: {
              UserTweetsAndReplies: { queryId: "query", features: {} },
              TweetResultByRestId: { queryId: "lookup", features: {} },
            },
          })
        : Response.json(pairConfiguration().pairs)) as typeof fetch);
    const fetchImplementation = pairRecordingFetch(used, (_operation, verification) =>
      verification === "AQID" ? 404 : 200,
    );
    const first = pairClient(async () => await provider.get(), fetchImplementation, [0]);
    const second = pairClient(async () => await provider.get(), fetchImplementation, [0]);

    await first.fetchUserTweetsAndReplies(target);
    expect((await second.fetchUserTweetsAndReplies(target)).responseStatus).toBe(200);
    expect(used).toEqual(["AQID", "BAUG"]);
  });

  test("ある操作で全 pair が 404 になっても、別の操作で外した pair は戻さない", async () => {
    const used: string[] = [];
    const client = pairClient(
      pairConfiguration(),
      pairRecordingFetch(used, (operation, verification) =>
        operation === "TweetResultByRestId" || verification === "AQID" ? 404 : 200,
      ),
      [0],
    );

    await client.fetchUserTweetsAndReplies(target);
    await client.fetchTweetResult("1");
    await client.fetchTweetResult("1");
    expect((await client.fetchUserTweetsAndReplies(target)).responseStatus).toBe(200);
    expect(used).toEqual(["AQID", "AQID", "BAUG", "BAUG"]);
  });

  test("クライアントは補完の完了判定に使う投稿枠と判別できないエントリを解析結果から渡す", async () => {
    const responses = [
      [entry("tweet-2", tweet("2", {}))],
      [{ entryId: "promoted-1", content: {} }],
    ].map((entries) =>
      JSON.stringify({
        data: {
          user: {
            result: {
              timeline: { timeline: { instructions: [{ type: "TimelineAddEntries", entries }] } },
            },
          },
        },
      }),
    );
    const fetchImplementation = (async () =>
      new Response(responses.shift(), { status: 200 })) as unknown as typeof fetch;
    const client = new XInternalGraphqlClient(
      { authToken: "a", csrfToken: "c", bearerToken: "b" },
      {
        operations: {
          UserTweetsAndReplies: { queryId: "query", features: {} },
          TweetResultByRestId: { queryId: "lookup", features: {} },
        },
        pairs: [{ verification: "AQID", animationKey: "k" }],
      },
      fetchImplementation,
    );
    const target = { userId: "42", handle: "example" };

    expect(await client.fetchUserTweetsAndReplies(target, "cursor-1")).toMatchObject({
      parseError: null,
      unpinnedPostIds: ["2"],
      entryPostIds: [["2"]],
      hasUnknownEntries: false,
    });
    expect(await client.fetchUserTweetsAndReplies(target, "cursor-2")).toMatchObject({
      parseError: null,
      unpinnedPostIds: [],
      hasUnknownEntries: true,
    });
  });

  test("Bottomカーソルを要求へ渡し、429とHTTP 200のエラー本文を成功扱いしない", async () => {
    const requested: URL[] = [];
    let redirect: RequestRedirect | undefined;
    let response = new Response("rate limited", { status: 429 });
    const client = new XInternalGraphqlClient(
      { authToken: "a", csrfToken: "c", bearerToken: "b" },
      {
        operations: {
          UserTweetsAndReplies: { queryId: "query", features: {} },
          TweetResultByRestId: { queryId: "lookup", features: {} },
        },
        pairs: [{ verification: "AQID", animationKey: "k" }],
      },
      (async (input: string | URL | Request, init?: RequestInit) => {
        redirect = init?.redirect;
        requested.push(new URL(String(input)));
        return response;
      }) as typeof fetch,
    );

    const limited = await client.fetchUserTweetsAndReplies(
      { userId: "42", handle: "example" },
      "cursor-1",
    );
    expect(limited.error).toContain("HTTP 429");
    expect(redirect).toBe("error");
    expect(JSON.parse(requested[0]!.searchParams.get("variables")!)).toMatchObject({
      cursor: "cursor-1",
    });

    response = Response.json({ errors: [{ message: "bad request" }] });
    const apiError = await client.fetchUserTweetsAndReplies({ userId: "42", handle: "example" });
    expect(apiError.error).toBeNull();
    expect(apiError.parseError).toContain("bad request");
    response = Response.json({ data: {} });
    const malformed = await client.fetchUserTweetsAndReplies({ userId: "42", handle: "example" });
    expect(malformed.parseError).toContain("正常なタイムライン構造");
  });
});

function timelinePage(instructions: object[]): ReturnType<typeof extractTimelinePage> {
  return extractTimelinePage({
    data: { user: { result: { timeline: { timeline: { instructions } } } } },
  });
}

function entry(entryId: string, itemContent: object): object {
  return { entryId, content: { itemContent } };
}

function tweetByUser(user: object): object {
  return {
    rest_id: "1",
    core: { user_results: { result: { rest_id: "99", ...user } } },
    legacy: { created_at: "Thu Sep 03 00:00:00 +0000 2026", user_id_str: "99" },
  };
}

function tweet(
  id: string,
  legacy: object,
  extra: object = {},
): { tweet_results: { result: object } } {
  return {
    tweet_results: {
      result: {
        __typename: "Tweet",
        rest_id: id,
        core: {
          user_results: {
            result: { rest_id: "99", core: { screen_name: "Example", name: "例の表示名" } },
          },
        },
        legacy: { created_at: "Thu Sep 03 00:00:00 +0000 2026", user_id_str: "99", ...legacy },
        ...extra,
      },
    },
  };
}

const target = { userId: "42", handle: "example" };

function pairConfiguration() {
  return {
    operations: {
      UserTweetsAndReplies: { queryId: "query", features: {} },
      TweetResultByRestId: { queryId: "lookup", features: {} },
    },
    pairs: [
      { verification: "AQID", animationKey: "k" },
      { verification: "BAUG", animationKey: "k" },
    ],
  };
}

function pairClient(
  configuration: ConstructorParameters<typeof XInternalGraphqlClient>[1],
  fetchImplementation: typeof fetch,
  randoms: number[],
): XInternalGraphqlClient {
  let index = 0;
  return new XInternalGraphqlClient(
    { authToken: "a", csrfToken: "c", bearerToken: "b" },
    configuration,
    fetchImplementation,
    () => randoms[Math.min(index++, randoms.length - 1)]!,
  );
}

/**
 * transaction ID から verification を復元して記録し、操作と verification から決めた状態で応答する。
 * `override` が応答を返したときはそれを使う。
 */
function pairRecordingFetch(
  used: string[],
  status: (operation: string, verification: string) => number,
  override: (verification: string) => Response | null = () => null,
): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const header = new Headers(init?.headers).get("x-client-transaction-id")!;
    const bytes = Buffer.from(header, "base64");
    const plain = [...bytes.subarray(1)].map((byte) => byte ^ bytes[0]!);
    const verification = Buffer.from(plain.slice(0, plain.length - 21)).toString("base64");
    used.push(verification);
    const operation = new URL(String(input)).pathname.split("/").at(-1)!;
    return (
      override(verification) ?? new Response("{}", { status: status(operation, verification) })
    );
  }) as typeof fetch;
}

test("設定取得中に停止すると共有設定を待たずに抜け、投稿を要求しない", async () => {
  const controller = new AbortController();
  const pending = Promise.withResolvers<ReturnType<typeof pairConfiguration>>();
  const used: string[] = [];
  const client = pairClient(
    () => pending.promise,
    pairRecordingFetch(used, () => 200),
    [0],
  );
  const pollTarget = { userId: "42", handle: "example" };
  const request = client.fetchUserTweetsAndReplies(pollTarget, "cursor", controller.signal);
  controller.abort();
  try {
    await expect(Promise.race([request, Bun.sleep(100)])).rejects.toBe(controller.signal.reason);
  } finally {
    pending.resolve(pairConfiguration());
    await request.catch(() => undefined);
  }
  expect(used).toHaveLength(0);
  await client.fetchUserTweetsAndReplies(pollTarget);
  expect(used).toHaveLength(1);
});

test("投稿を要求した後の停止も HTTP に伝わる", async () => {
  const controller = new AbortController();
  let signal: AbortSignal | undefined;
  const fetchImplementation = (async (_url: unknown, init: RequestInit) => {
    signal = init.signal ?? undefined;
    return new Response("{}");
  }) as typeof fetch;
  const client = pairClient(pairConfiguration(), fetchImplementation, [0]);
  await client.fetchUserTweetsAndReplies(
    { userId: "42", handle: "example" },
    undefined,
    controller.signal,
  );
  expect(signal?.aborted).toBe(false);
  controller.abort();
  expect(signal?.aborted).toBe(true);
});
