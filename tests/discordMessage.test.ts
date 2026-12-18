import { describe, expect, test } from "bun:test";

import { parseArguments, readMessages } from "../scripts/discordMessage";

const LINK = "https://discord.com/channels/1/22/333";
const ARGUMENTS = { channelId: "22", messageId: "333", around: 10, tokenEnv: "DISCORD_TOKEN" };

function fakeFetch(response: Response, calls: { url: string; init?: RequestInit }[] = []) {
  return (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return response;
  }) as unknown as typeof fetch;
}

describe("parseArguments", () => {
  test("URL だけなら既定の件数と DISCORD_TOKEN を使う", () => {
    expect(parseArguments([LINK])).toEqual(ARGUMENTS);
  });

  test("件数と Token の環境変数名を受け取る", () => {
    expect(parseArguments([LINK, "--token-env", "READER_TOKEN", "--around", "50"])).toEqual({
      ...ARGUMENTS,
      around: 50,
      tokenEnv: "READER_TOKEN",
    });
  });

  test.each([
    [[]],
    [["https://example.com/channels/1/22/333"]],
    [["https://discord.com/channels/1/22"]],
    [[LINK, "--around"]],
    [[LINK, "--around", "0"]],
    [[LINK, "--around", "101"]],
    [[LINK, "--unknown", "1"]],
    [[LINK, "--token-env", "abc.DEF-123"]],
  ])("読めない引数 %j を拒否する", (args) => {
    expect(() => parseArguments(args)).toThrow("使用方法");
  });
});

describe("readMessages", () => {
  test("GET で読み、古い順に並べ、指定したメッセージだけに埋め込みの中身を付ける", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const embed = { type: "rich", description: "本文" };
    const message = { author: { username: "bot" }, flags: 0, edited_timestamp: null };
    const body = [
      { ...message, id: "444", timestamp: "t2", content: "後", embeds: [embed] },
      { ...message, id: "333", timestamp: "t1", content: "対象", embeds: [embed] },
    ];

    const messages = await readMessages(ARGUMENTS, "secret", fakeFetch(Response.json(body), calls));

    expect(messages).toEqual([
      {
        target: true,
        id: "333",
        timestamp: "t1",
        editedTimestamp: null,
        author: "bot",
        flags: 0,
        content: "対象",
        embedCount: 1,
        embeds: [embed],
      },
      {
        target: false,
        id: "444",
        timestamp: "t2",
        editedTimestamp: null,
        author: "bot",
        flags: 0,
        content: "後",
        embedCount: 1,
      },
    ]);
    expect(calls.map((call) => call.url)).toEqual([
      "https://discord.com/api/v10/channels/22/messages?around=333&limit=10",
    ]);
    const request = new Request(calls[0]!.url, calls[0]!.init);
    expect(request.method).toBe("GET");
    expect(request.headers.get("Authorization")).toBe("Bot secret");
  });

  test("閲覧できなければ環境変数名と HTTP status を示し、Token は出さない", async () => {
    const response = Response.json({ message: "Missing Access", code: 50001 }, { status: 403 });
    const error: unknown = await readMessages(ARGUMENTS, "secret", fakeFetch(response)).catch(
      (reason: unknown) => reason,
    );
    expect(String(error)).toContain("DISCORD_TOKEN の Bot では読めません: HTTP 403");
    expect(String(error)).not.toContain("secret");
  });

  test("指定したメッセージが無ければ、前後の発言だけを返さず、権限の可能性も示して失敗する", async () => {
    for (const body of [[], [{ id: "444", content: "後", embeds: [] }]]) {
      await expect(
        readMessages(ARGUMENTS, "secret", fakeFetch(Response.json(body))),
      ).rejects.toThrow(
        "メッセージ 333 が見つかりません。削除されたか、DISCORD_TOKEN の Bot に「メッセージ履歴を読む」の権限",
      );
    }
  });

  test("中身が空で返ったら、埋め込み 0 件とせずに失敗する", async () => {
    const response = Response.json([
      { id: "333", content: "", embeds: [], attachments: [], components: [] },
    ]);
    await expect(readMessages(ARGUMENTS, "secret", fakeFetch(response))).rejects.toThrow(
      "Message Content Intent",
    );
  });

  test("本文があって埋め込みが無いメッセージは、埋め込み 0 件として返す", async () => {
    const response = Response.json([
      { id: "333", content: "https://example.com", embeds: [], attachments: [], components: [] },
    ]);
    const [message] = await readMessages(ARGUMENTS, "secret", fakeFetch(response));
    expect(message?.embedCount).toBe(0);
  });
});
