import { describe, expect, test } from "bun:test";

import { DiscordAPIError, MessageFlags, PermissionFlagsBits, type Client } from "discord.js";

import { DiscordChannelPostSender } from "../src/bot/postSender";

function sender(channel: unknown): DiscordChannelPostSender {
  const client = {
    user: { id: "bot" },
    channels: {
      async fetch() {
        return channel;
      },
    },
  } as unknown as Client;
  return new DiscordChannelPostSender(client);
}

function discordError(code: number, httpStatus: number, message: string): DiscordAPIError {
  return new DiscordAPIError({ message, code }, code, httpStatus, "GET", "/channels/c/messages/m", {
    body: undefined,
    files: undefined,
  });
}

describe("DiscordChannelPostSender", () => {
  test("取得時にキャッシュを迂回して埋め込みと抑止を判定する", async () => {
    const fetches: unknown[] = [];
    const postSender = sender({
      messages: {
        async fetch(options: unknown) {
          fetches.push(options);
          return {
            embeds: [{}],
            flags: { has: (flag: MessageFlags) => flag === MessageFlags.SuppressEmbeds },
          };
        },
      },
    });
    expect(await postSender.checkMessage("c", "m")).toEqual({
      status: "found",
      hasEmbeds: true,
      suppressed: true,
    });
    expect(fetches).toEqual([{ message: "m", force: true }]);
  });

  test("埋め込みの無いメッセージは、埋め込みなしと判定する", async () => {
    const postSender = sender({
      messages: { fetch: async () => ({ embeds: [], flags: { has: () => false } }) },
    });
    expect(await postSender.checkMessage("c", "m")).toEqual({
      status: "found",
      hasEmbeds: false,
      suppressed: false,
    });
  });

  test("見つからないか権限が足りないメッセージを unavailable として返す", async () => {
    for (const [code, httpStatus, message] of [
      [10003, 404, "Unknown Channel"],
      [10008, 404, "Unknown Message"],
      [50001, 403, "Missing Access"],
      [50013, 403, "Missing Permissions"],
    ] as const) {
      const postSender = sender({
        messages: {
          async fetch() {
            throw discordError(code, httpStatus, message);
          },
        },
      });
      expect(await postSender.checkMessage("c", "m")).toEqual({ status: "unavailable" });
    }
  });

  test("ほかの Discord のエラーは error として返す", async () => {
    const error = discordError(0, 500, "Internal Server Error");
    const postSender = sender({
      messages: {
        async fetch() {
          throw error;
        },
      },
    });
    expect(await postSender.checkMessage("c", "m")).toEqual({ status: "error", error });
  });

  test("通信エラーは error として返す", async () => {
    const error = new Error("network");
    const postSender = sender({
      messages: {
        async fetch() {
          throw error;
        },
      },
    });
    expect(await postSender.checkMessage("c", "m")).toEqual({ status: "error", error });
  });

  test("本文を取得せず flags の PATCH で抑止を付け外しする", async () => {
    const edits: unknown[] = [];
    const postSender = sender({
      messages: {
        async edit(messageId: string, options: unknown) {
          edits.push({ messageId, options });
        },
      },
    });
    await postSender.setEmbedsSuppressed("c", "m", true);
    await postSender.setEmbedsSuppressed("c", "m", false);
    expect(edits).toEqual([
      { messageId: "m", options: { flags: MessageFlags.SuppressEmbeds } },
      { messageId: "m", options: { flags: [] } },
    ]);
  });

  test("同じ送信の送り直しだけ、Discord が二重に作らないための値を同じにする", async () => {
    const sent: Array<{ nonce: string; enforceNonce: boolean }> = [];
    const postSender = sender({
      isSendable: () => true,
      async send(options: { nonce: string; enforceNonce: boolean }) {
        sent.push(options);
        return { id: "m" };
      },
    });
    await postSender.sendPostUrl("c", "https://x.com/a/status/1", "1:1");
    await postSender.sendPostUrl("c", "https://fixupx.com/a/status/1", "1:1");
    await postSender.sendPostUrl("c", "https://x.com/a/status/1", "1:2");
    await postSender.sendPostUrl("d", "https://x.com/a/status/1", "1:1");

    const nonces = sent.map((options) => options.nonce);
    expect(nonces[1]).toBe(nonces[0]);
    expect(new Set(nonces).size).toBe(3);
    expect(nonces.every((nonce) => nonce.length <= 25)).toBe(true);
    expect(sent.every((options) => options.enforceNonce)).toBe(true);
  });

  test("チャンネルが見つからないか送信できなければ、送らずに例外にする", async () => {
    for (const channel of [null, { isSendable: () => false }]) {
      await expect(sender(channel).sendPostUrl("c", "url", "1:1")).rejects.toThrow(
        "Discord チャンネルへ送信できません: c",
      );
    }
  });

  test("送信先の Embed Links 権限を返す", async () => {
    const sent: unknown[] = [];
    const channel = {
      isSendable: () => true,
      permissionsFor: () => ({ has: (flag: bigint) => flag === PermissionFlagsBits.EmbedLinks }),
      async send(options: unknown) {
        sent.push(options);
        return { id: "m" };
      },
    };
    expect(await sender(channel).sendPostUrl("c", "https://fixupx.com/a/status/1", "1:1")).toEqual({
      messageId: "m",
      embedLinks: true,
    });
    expect(sent).toMatchObject([
      { content: "https://fixupx.com/a/status/1", allowedMentions: { parse: [] } },
    ]);
    expect(
      await sender({ ...channel, permissionsFor: () => null }).sendPostUrl("c", "url", "1:1"),
    ).toEqual({
      messageId: "m",
      embedLinks: null,
    });
    const throwing = {
      ...channel,
      permissionsFor: () => {
        throw new Error("cache miss");
      },
    };
    expect(await sender(throwing).sendPostUrl("c", "url", "1:1")).toEqual({
      messageId: "m",
      embedLinks: null,
    });
    expect(
      await sender({ ...channel, permissionsFor: undefined }).sendPostUrl("c", "url", "1:1"),
    ).toEqual({
      messageId: "m",
      embedLinks: null,
    });
  });
});
