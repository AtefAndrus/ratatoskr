import { describe, expect, test } from "bun:test";

import {
  type Interaction,
  MessageFlags,
  PermissionsBitField,
  type PermissionsString,
} from "discord.js";

import {
  createInteractionCreateHandler,
  watchAutocompleteChoices,
} from "../src/bot/events/interactionCreate";
import { WatchService } from "../src/services/watchService";
import { clearRecentLogs, getRecentLogs } from "../src/utils/logger";
import { metrics } from "../src/utils/metrics";
import { addReceiver, addTarget, createTestContext, type TestContext } from "./helpers/database";

const EPHEMERAL = MessageFlags.Ephemeral;
const NO_MENTIONS = { parse: [] };
const CHANNEL = { id: "c1", guildId: "g1" };

type Call = [method: string, payload?: unknown];

interface CommandInput {
  subcommand: string;
  guildId?: string | null;
  strings?: Record<string, string>;
  booleans?: Record<string, boolean>;
  /** コマンドの channel オプションで選んだチャンネル。 */
  channelOption?: object | null;
  /** コマンドを実行したチャンネル。 */
  channel?: object | null;
  botMember?: object | null;
  /** 応答のメソッドごとの、失敗させる回数。 */
  failures?: Record<string, number>;
}

interface AutocompleteInput {
  commandName?: string;
  guildId?: string | null;
  /** 入力中のオプションの名前。 */
  option?: string;
  value?: string;
}

/**
 * 応答の呼び出しを順に記録し、deferred と replied を discord.js と同じ時点で変える。
 * 前の応答が終わる前の呼び出しと、discord.js が受け付けない順序の呼び出しは例外にする。
 */
function fakeCommand(input: CommandInput): {
  interaction: Interaction;
  calls: Call[];
  isIdle: () => boolean;
} {
  const calls: Call[] = [];
  const attempts: Record<string, number> = {};
  let busy = false;
  const send = async (method: string, payload?: unknown): Promise<void> => {
    if (busy) throw new Error(`${method} の前の応答が終わっていない`);
    const responded = interaction.deferred || interaction.replied;
    if (responded === (method === "reply" || method === "deferReply"))
      throw new Error(`${method} を呼べる段階ではない`);
    busy = true;
    calls.push(payload === undefined ? [method] : [method, payload]);
    await Bun.sleep(0);
    busy = false;
    const attempt = (attempts[method] ?? 0) + 1;
    attempts[method] = attempt;
    if (attempt <= (input.failures?.[method] ?? 0)) throw new Error(`${method} failed ${attempt}`);
  };
  const interaction = {
    commandName: "watch",
    guildId: input.guildId === undefined ? "g1" : input.guildId,
    guild: { members: { me: input.botMember ?? null } },
    channel: input.channel === undefined ? CHANNEL : input.channel,
    user: { id: "u1" },
    deferred: false,
    replied: false,
    isAutocomplete: () => false,
    isChatInputCommand: () => true,
    options: {
      getSubcommand: () => input.subcommand,
      getString: (name: string, required = false) => {
        const value = input.strings?.[name] ?? null;
        if (value === null && required) throw new Error(`${name} がありません`);
        return value;
      },
      getBoolean: (name: string) => input.booleans?.[name] ?? null,
      getChannel: (name: string) => (name === "channel" ? (input.channelOption ?? null) : null),
    },
    async reply(payload: unknown) {
      await send("reply", payload);
      interaction.replied = true;
    },
    async deferReply(payload?: unknown) {
      await send("deferReply", payload);
      interaction.deferred = true;
    },
    async editReply(payload: unknown) {
      await send("editReply", payload);
      interaction.replied = true;
    },
    async deleteReply() {
      await send("deleteReply");
    },
    async followUp(payload: unknown) {
      await send("followUp", payload);
      interaction.replied = true;
    },
  };
  return { interaction: interaction as unknown as Interaction, calls, isIdle: () => !busy };
}

function channelWith(permissions: PermissionsString[], isThread = false): object {
  return {
    ...CHANNEL,
    isThread: () => isThread,
    permissionsFor: () => new PermissionsBitField(permissions),
  };
}

function ephemeralError(detail: string): object {
  return { content: `**エラー**\n${detail}`, flags: EPHEMERAL };
}

async function withHandler(
  run: (tools: {
    context: TestContext;
    execute: (input: CommandInput) => Promise<Call[]>;
    complete: (input?: AutocompleteInput) => Promise<unknown[]>;
  }) => Promise<void>,
  configureTarget?: () => Promise<never>,
): Promise<void> {
  const context = createTestContext();
  metrics.reset();
  clearRecentLogs();
  try {
    const handler = createInteractionCreateHandler(
      new WatchService(
        context.receivers,
        context.targets,
        context.routes,
        {
          configureTarget:
            configureTarget ??
            (async (_receiver, handle) => ({
              userId: `id-${handle}`,
              handle,
              displayName: handle.toUpperCase(),
            })),
          requestReconcile: () => undefined,
        },
        context.guildSettings,
      ),
    );
    await run({
      context,
      execute: async (input) => {
        const { interaction, calls, isIdle } = fakeCommand(input);
        await handler(interaction);
        expect(isIdle()).toBe(true);
        return calls;
      },
      complete: async (input = {}) => {
        const responses: unknown[] = [];
        await handler({
          commandName: input.commandName ?? "watch",
          guildId: input.guildId === undefined ? "g1" : input.guildId,
          isAutocomplete: () => true,
          options: {
            getFocused: () => ({ name: input.option ?? "account", value: input.value ?? "" }),
          },
          respond: async (choices: unknown) => {
            responses.push(choices);
          },
        } as unknown as Interaction);
        return responses;
      },
    });
  } finally {
    metrics.reset();
    context.db.close();
  }
}

describe("watch コマンドの autocomplete", () => {
  test("候補の表示名と処理値を分離する", () => {
    const suggestion = { handle: "usao926", displayName: "USAO@山奥" };
    expect(
      watchAutocompleteChoices([
        { ...suggestion, userId: "1", sharesHandle: false },
        { ...suggestion, userId: "2", sharesHandle: true },
      ]),
    ).toEqual([
      { name: "@usao926 (USAO@山奥)", value: "user:1" },
      { name: "@usao926 [2] (USAO@山奥)", value: "user:2" },
    ]);
  });

  test("候補の表示名は、Discord が受け付ける 100 文字までに切る", () => {
    const [choice] = watchAutocompleteChoices([
      { userId: "1", handle: "example", displayName: "a".repeat(200), sharesHandle: false },
    ]);
    expect(choice?.name).toBe(`@example (${"a".repeat(90)}`);
  });

  test("account の入力に合う、実行したサーバーの監視対象を返す", async () => {
    await withHandler(async ({ context, complete }) => {
      for (const [handle, guildId] of [
        ["example", "g1"],
        ["unrelated", "g1"],
        ["example_other", "g2"],
      ] as const) {
        const targetId = addTarget(context, { userId: `id-${handle}`, handle });
        context.routes.add({ targetId, guildId, channelId: "c1" });
      }

      expect(await complete({ value: "exam" })).toEqual([
        [{ name: "@example (example)", value: "user:id-example" }],
      ]);
    });
  });

  test("サーバーの外と、account でないオプションには候補を出さず、別のコマンドには応答しない", async () => {
    await withHandler(async ({ context, complete }) => {
      context.routes.add({ targetId: addTarget(context), guildId: "g1", channelId: "c1" });

      expect(await complete({ guildId: null })).toEqual([[]]);
      expect(await complete({ option: "domain" })).toEqual([[]]);
      expect(await complete({ commandName: "other" })).toEqual([]);
    });
  });

  test("候補を調べられなければ、候補なしで応答する", async () => {
    await withHandler(async ({ context, complete }) => {
      context.db.run("DROP TABLE routes");

      expect(await complete()).toEqual([[]]);
      expect(getRecentLogs({ level: "warn" })).toEqual([
        expect.stringContaining("Autocomplete failed"),
      ]);
    });
  });
});

describe("watch コマンドの応答", () => {
  test("サーバーの外での実行と、投稿先を決められない実行は、本人だけに断る", async () => {
    await withHandler(async ({ execute }) => {
      expect(await execute({ subcommand: "list", guildId: null })).toEqual([
        ["reply", ephemeralError("このコマンドはサーバー内でのみ使用できます。")],
      ]);
      for (const channel of [null, { id: "dm" }, { id: "c9", guildId: "g9" }]) {
        for (const subcommand of ["add", "remove"]) {
          expect(await execute({ subcommand, strings: { account: "example" }, channel })).toEqual([
            ["reply", ephemeralError("投稿先チャンネルを特定できません。")],
          ]);
        }
      }
      expect(metrics.snapshot().counters).toEqual({
        "command.watch.add": 3,
        "command.watch.list": 1,
        "command.watch.remove": 3,
      });
    });
  });

  test("list は本人だけに見せ、2 通目からは並び順に追送する", async () => {
    await withHandler(async ({ context, execute }) => {
      // 登録した順とも数値の順とも違う並びにするため、桁数の違う名前を逆の順に登録する
      const handles = Array.from({ length: 60 }, (_, index) => `account_${index + 1}`).toSorted();
      for (const handle of handles.toReversed()) {
        const targetId = addTarget(context, { handle });
        context.routes.add({ targetId, guildId: "g1", channelId: "c1" });
      }

      context.guildSettings.setLinkDomain("g1", "fixvx.com");

      const calls = await execute({ subcommand: "list" });

      expect(calls.length).toBeGreaterThan(2);
      expect(calls.map(([method]) => method)).toEqual([
        "reply",
        ...calls.slice(1).map(() => "followUp"),
      ]);
      const listed = calls.flatMap(([, payload]) => [
        ...(payload as { content: string }).content.matchAll(/\[@(account_\d+)\]/g),
      ]);
      expect(listed.map((match) => match[1])).toEqual(handles);
      for (const [index, [, payload]] of calls.entries()) {
        expect(payload).toEqual({
          content: expect.stringContaining(`(${index + 1}/${calls.length})`),
          flags: EPHEMERAL,
          allowedMentions: NO_MENTIONS,
        });
      }
      expect(calls[0]?.[1]).toMatchObject({
        content: expect.stringContaining("投稿 URL のドメイン: fixvx.com"),
      });
    });
  });

  test("domain は現在の設定を本人だけに見せ、変更はサーバーに公開する", async () => {
    await withHandler(async ({ context, execute }) => {
      expect(await execute({ subcommand: "domain" })).toEqual([
        ["reply", { content: "投稿 URL のドメインは **x.com** です。", flags: EPHEMERAL }],
      ]);
      expect(await execute({ subcommand: "domain", strings: { domain: "example.com" } })).toEqual([
        ["reply", ephemeralError("対応していないドメインです。")],
      ]);
      expect(context.guildSettings.get("g1").linkDomain).toBe("x.com");
      expect(await execute({ subcommand: "domain", strings: { domain: "fixupx.com" } })).toEqual([
        ["reply", { content: "### 投稿 URL のドメインを変更しました\n**fixupx.com**" }],
      ]);
      expect(await execute({ subcommand: "domain" })).toEqual([
        ["reply", { content: "投稿 URL のドメインは **fixupx.com** です。", flags: EPHEMERAL }],
      ]);
      expect(context.guildSettings.get("g1").linkDomain).toBe("fixupx.com");
    });
  });

  test("add は公開の応答を先に確保してから登録し、結果で置き換える", async () => {
    await withHandler(async ({ context, execute }) => {
      addReceiver(context);

      const channelOption = { id: "c2", guildId: "g1" };
      const created = {
        subcommand: "add",
        strings: { account: "example", media: "photo" },
        booleans: { replies: false },
        channelOption,
      };
      const updated = { subcommand: "add", strings: { account: "example" }, channelOption };

      for (const [heading, input] of [
        ["監視対象を追加しました", created],
        ["監視対象の設定を更新しました", updated],
      ] as const) {
        expect(await execute(input)).toEqual([
          ["deferReply"],
          [
            "editReply",
            {
              content: [
                `### ${heading}`,
                "**EXAMPLE ([@example](https://x.com/i/user/id-example))**",
                "- 投稿先: <#c2>",
                "- 送る種別: 通常投稿, 引用, リポスト",
                "- 送るメディア: 画像付きのみ",
                "-# 除外: 返信",
              ].join("\n"),
              allowedMentions: NO_MENTIONS,
            },
          ],
        ]);
      }
      expect(context.routes.listByGuild("g1")).toMatchObject([
        {
          handle: "example",
          channelId: "c2",
          createdBy: "u1",
          mediaFilter: "photo",
          kinds: { posts: true, quotes: true, reposts: true, replies: false },
        },
      ]);
    });
  });

  test("add は Bot の権限と media の値を確認し、だめなら公開の応答を消して本人だけに断る", async () => {
    await withHandler(async ({ context, execute }) => {
      addReceiver(context);
      for (const permissions of [
        ["SendMessages"],
        ["ViewChannel", "SendMessagesInThreads"],
      ] satisfies PermissionsString[][]) {
        expect(
          await execute({
            subcommand: "add",
            strings: { account: "example" },
            channel: channelWith(permissions),
            botMember: {},
          }),
        ).toEqual([
          ["deferReply"],
          ["deleteReply"],
          ["followUp", ephemeralError("<#c1> に Bot の閲覧権限と送信権限がありません。")],
        ]);
      }
      expect(
        await execute({
          subcommand: "add",
          strings: { account: "example", media: "unknown" },
          channel: channelWith(["ViewChannel", "SendMessages"]),
          botMember: {},
        }),
      ).toEqual([
        ["deferReply"],
        ["deleteReply"],
        ["followUp", ephemeralError("対応していないメディアの絞り込みです。")],
      ]);
      expect(context.routes.listByGuild("g1")).toEqual([]);
      expect(metrics.snapshot().counters).toEqual({ "command.watch.add": 3 });
    });
  });

  test("add は、投稿先がスレッドなら、親チャンネルへの送信ではなくスレッドでの送信の権限を確認する", async () => {
    await withHandler(async ({ context, execute }) => {
      addReceiver(context);
      const addToThread = (permissions: PermissionsString[]) =>
        execute({
          subcommand: "add",
          strings: { account: "example" },
          channel: channelWith(permissions, true),
          botMember: {},
        });

      for (const permissions of [
        ["ViewChannel", "SendMessages"],
        ["SendMessagesInThreads"],
      ] satisfies PermissionsString[][]) {
        expect(await addToThread(permissions)).toEqual([
          ["deferReply"],
          ["deleteReply"],
          [
            "followUp",
            ephemeralError("<#c1> に Bot の閲覧権限とスレッドでの送信権限がありません。"),
          ],
        ]);
      }
      expect(context.routes.listByGuild("g1")).toEqual([]);

      const added = await addToThread(["ViewChannel", "SendMessagesInThreads"]);
      expect(added.map(([method]) => method)).toEqual(["deferReply", "editReply"]);
      expect(context.routes.listByGuild("g1")).toMatchObject([{ channelId: "c1" }]);
    });
  });

  test("remove の成功はサーバーに公開し、該当なしは本人だけに見せる", async () => {
    await withHandler(async ({ context, execute }) => {
      const targetId = addTarget(context, { handle: "example", displayName: "Example" });
      context.routes.add({ targetId, guildId: "g1", channelId: "c1" });
      context.routes.add({ targetId, guildId: "g1", channelId: "c2" });
      const remove = {
        subcommand: "remove",
        strings: { account: "example" },
        channelOption: { id: "c2", guildId: "g1" },
      };

      expect(await execute(remove)).toEqual([
        [
          "reply",
          {
            content: [
              "### 監視対象から外しました",
              "**Example ([@example](https://x.com/i/user/user-example))**",
              "- 投稿先: <#c2>",
            ].join("\n"),
            allowedMentions: NO_MENTIONS,
          },
        ],
      ]);
      expect(await execute(remove)).toEqual([
        [
          "reply",
          {
            ...ephemeralError("該当する監視対象と投稿先の組はありません。"),
            allowedMentions: NO_MENTIONS,
          },
        ],
      ]);
      expect(context.routes.listByGuild("g1").map((route) => route.channelId)).toEqual(["c1"]);
    });
  });
});

describe("watch コマンドの例外", () => {
  test("WatchServiceError はその文面だけを、ほかの例外は前置きを添えて、応答の段階に合う方法で知らせる", async () => {
    await withHandler(
      async ({ context, execute }) => {
        addReceiver(context);
        expect(await execute({ subcommand: "add", strings: { account: "example" } })).toEqual([
          ["deferReply"],
          ["deleteReply"],
          ["followUp", ephemeralError("X 側の設定に失敗しました: HTTP 403")],
        ]);
        const [reply] = await execute({ subcommand: "remove", strings: { account: "a b" } });
        expect(reply).toEqual([
          "reply",
          {
            content: expect.stringContaining(
              "**エラー**\nコマンドの実行中にエラーが発生しました: 不正な X アカウント名です",
            ),
            flags: EPHEMERAL,
          },
        ]);
        expect(metrics.snapshot().counters["command.errors"]).toBe(2);
      },
      () => Promise.reject(new Error("HTTP 403")),
    );
  });

  test("応答した後の例外は追送で知らせ、知らせること自体の失敗は外へ投げない", async () => {
    await withHandler(async ({ context, execute }) => {
      for (let index = 0; index < 60; index += 1) {
        const targetId = addTarget(context, { handle: `account_${index}` });
        context.routes.add({ targetId, guildId: "g1", channelId: "c1" });
      }

      const calls = await execute({ subcommand: "list", failures: { followUp: 2 } });

      expect(calls.map(([method]) => method)).toEqual(["reply", "followUp", "followUp"]);
      expect(calls[2]?.[1]).toEqual(
        ephemeralError("コマンドの実行中にエラーが発生しました: followUp failed 1"),
      );
      expect(metrics.snapshot().counters["command.errors"]).toBe(1);
      expect(getRecentLogs({ level: "error" })).toEqual([
        expect.stringMatching(/\[ERROR\] Command execution failed .*followUp failed 1/),
        expect.stringMatching(/\[ERROR\] Failed to send error message .*followUp failed 2/),
      ]);
    });
  });

  test("add の結果に書き換えられなかったら、公開の応答を消して本人だけに知らせる", async () => {
    await withHandler(async ({ context, execute }) => {
      addReceiver(context);

      const calls = await execute({
        subcommand: "add",
        strings: { account: "example" },
        failures: { editReply: 1 },
      });

      expect(calls.map(([method]) => method)).toEqual([
        "deferReply",
        "editReply",
        "deleteReply",
        "followUp",
      ]);
      expect(calls[3]?.[1]).toEqual(
        ephemeralError("コマンドの実行中にエラーが発生しました: editReply failed 1"),
      );
      expect(metrics.snapshot().counters["command.errors"]).toBe(1);
    });
  });

  test("公開の応答を消せなかったら、消し直してから本人だけに知らせる", async () => {
    await withHandler(async ({ context, execute }) => {
      addReceiver(context);

      expect(
        await execute({
          subcommand: "add",
          strings: { account: "example", media: "unknown" },
          failures: { deleteReply: 1 },
        }),
      ).toEqual([
        ["deferReply"],
        ["deleteReply"],
        ["deleteReply"],
        [
          "followUp",
          ephemeralError("コマンドの実行中にエラーが発生しました: deleteReply failed 1"),
        ],
      ]);
      expect(metrics.snapshot().counters["command.errors"]).toBe(1);
    });
  });

  test("公開の応答を消し直すことにも失敗したら、記録だけを残して外へ投げない", async () => {
    await withHandler(async ({ context, execute }) => {
      addReceiver(context);

      const calls = await execute({
        subcommand: "add",
        strings: { account: "example", media: "unknown" },
        failures: { deleteReply: 2 },
      });

      expect(calls.map(([method]) => method)).toEqual(["deferReply", "deleteReply", "deleteReply"]);
      expect(getRecentLogs({ level: "error" })).toEqual([
        expect.stringMatching(/\[ERROR\] Command execution failed .*deleteReply failed 1/),
        expect.stringMatching(/\[ERROR\] Failed to send error message .*deleteReply failed 2/),
      ]);
    });
  });

  test("公開の応答を確保できなかった add は、登録を始めずに本人だけに知らせる", async () => {
    let configured = 0;
    await withHandler(
      async ({ context, execute }) => {
        addReceiver(context);

        expect(
          await execute({
            subcommand: "add",
            strings: { account: "example" },
            failures: { deferReply: 1 },
          }),
        ).toEqual([
          ["deferReply"],
          ["reply", ephemeralError("コマンドの実行中にエラーが発生しました: deferReply failed 1")],
        ]);
        expect(context.routes.listByGuild("g1")).toEqual([]);
      },
      async () => {
        configured += 1;
        throw new Error("X 側の設定を始めた");
      },
    );
    expect(configured).toBe(0);
  });

  test("account が欠けた実行は、公開の応答を確保する前に例外として知らせる", async () => {
    await withHandler(async ({ execute }) => {
      for (const subcommand of ["add", "remove"]) {
        for (const channel of [CHANNEL, null]) {
          expect(await execute({ subcommand, channel })).toEqual([
            [
              "reply",
              ephemeralError("コマンドの実行中にエラーが発生しました: account がありません"),
            ],
          ]);
        }
      }
      expect(metrics.snapshot().counters["command.errors"]).toBe(4);
    });
  });
});
