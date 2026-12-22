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
  failOn?: string;
}

/** 応答の呼び出しを順に記録し、deferred と replied を discord.js と同じ時点で変える。 */
function fakeCommand(input: CommandInput): { interaction: Interaction; calls: Call[] } {
  const calls: Call[] = [];
  const record = (method: string, payload?: unknown): void => {
    calls.push(payload === undefined ? [method] : [method, payload]);
    if (input.failOn === method) throw new Error(`${method} failed`);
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
      getString: (name: string) => input.strings?.[name] ?? null,
      getBoolean: (name: string) => input.booleans?.[name] ?? null,
      getChannel: () => input.channelOption ?? null,
    },
    async reply(payload: unknown) {
      record("reply", payload);
      interaction.replied = true;
    },
    async deferReply(payload?: unknown) {
      record("deferReply", payload);
      interaction.deferred = true;
    },
    async editReply(payload: unknown) {
      record("editReply", payload);
      interaction.replied = true;
    },
    async deleteReply() {
      record("deleteReply");
    },
    async followUp(payload: unknown) {
      record("followUp", payload);
      interaction.replied = true;
    },
  };
  return { interaction: interaction as unknown as Interaction, calls };
}

function channelWithout(missing?: PermissionsString): object {
  const permissions = new PermissionsBitField(["ViewChannel", "SendMessages"]);
  return {
    ...CHANNEL,
    permissionsFor: () => (missing === undefined ? permissions : permissions.remove(missing)),
  };
}

function ephemeralError(detail: string): object {
  return { content: `**エラー**\n${detail}`, flags: EPHEMERAL };
}

async function withHandler(
  run: (tools: {
    context: TestContext;
    execute: (input: CommandInput) => Promise<Call[]>;
  }) => Promise<void>,
  configureTarget?: () => Promise<never>,
): Promise<void> {
  const context = createTestContext();
  metrics.reset();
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
        const { interaction, calls } = fakeCommand(input);
        await handler(interaction);
        return calls;
      },
    });
  } finally {
    metrics.reset();
    context.db.close();
  }
}

describe("watch コマンドの autocomplete", () => {
  test("候補の表示名と処理値を分離する", () => {
    expect(watchAutocompleteChoices([{ handle: "usao926", displayName: "USAO@山奥" }])).toEqual([
      { name: "@usao926 (USAO@山奥)", value: "usao926" },
    ]);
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
      for (let index = 0; index < 60; index += 1) {
        const targetId = addTarget(context, { handle: `account_${index}` });
        context.routes.add({ targetId, guildId: "g1", channelId: "c1" });
      }

      const calls = await execute({ subcommand: "list" });

      expect(calls.length).toBeGreaterThan(2);
      expect(calls.map(([method]) => method)).toEqual([
        "reply",
        ...calls.slice(1).map(() => "followUp"),
      ]);
      for (const [index, [, payload]] of calls.entries()) {
        expect(payload).toEqual({
          content: expect.stringContaining(`(${index + 1}/${calls.length})`),
          flags: EPHEMERAL,
          allowedMentions: NO_MENTIONS,
        });
      }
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
      expect(context.guildSettings.get("g1").linkDomain).toBe("fixupx.com");
    });
  });

  test("add は公開の応答を先に確保してから登録し、結果で置き換える", async () => {
    await withHandler(async ({ context, execute }) => {
      addReceiver(context);

      const calls = await execute({
        subcommand: "add",
        strings: { account: "example", media: "photo" },
        booleans: { replies: false },
        channelOption: { id: "c2", guildId: "g1" },
      });

      expect(calls).toEqual([
        ["deferReply"],
        [
          "editReply",
          { content: expect.stringContaining("- 投稿先: <#c2>"), allowedMentions: NO_MENTIONS },
        ],
      ]);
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
      for (const missing of ["ViewChannel", "SendMessages"] as const) {
        expect(
          await execute({
            subcommand: "add",
            strings: { account: "example" },
            channel: channelWithout(missing),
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
          channel: channelWithout(),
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

  test("remove の成功はサーバーに公開し、該当なしは本人だけに見せる", async () => {
    await withHandler(async ({ context, execute }) => {
      const targetId = addTarget(context, { handle: "example" });
      context.routes.add({ targetId, guildId: "g1", channelId: "c1" });
      const remove = { subcommand: "remove", strings: { account: "example" } };

      expect(await execute(remove)).toEqual([
        [
          "reply",
          {
            content: expect.stringContaining("### 監視対象から外しました"),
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

      const calls = await execute({ subcommand: "list", failOn: "followUp" });

      expect(calls.map(([method]) => method)).toEqual(["reply", "followUp", "followUp"]);
      expect(calls[2]?.[1]).toEqual(
        ephemeralError("コマンドの実行中にエラーが発生しました: followUp failed"),
      );
    });
  });
});
