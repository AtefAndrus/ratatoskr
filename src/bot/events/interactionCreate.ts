import {
  type AutocompleteInteraction,
  type ChatInputCommandInteraction,
  type Interaction,
  MessageFlags,
  PermissionFlagsBits,
} from "discord.js";

import { isLinkDomain } from "../../linkDomain";
import { isMediaFilter } from "../../mediaFilter";
import { POST_KINDS, type RouteKinds } from "../../postKinds";
import {
  type WatchService,
  WatchServiceError,
  type WatchSuggestion,
  watchTargetLabel,
  watchTargetValue,
} from "../../services/watchService";
import { errorText } from "../../utils/errorText";
import { logger } from "../../utils/logger";
import { metrics } from "../../utils/metrics";
import {
  errorMessage,
  linkDomainMessage,
  watchAddedMessage,
  watchListMessage,
  watchRemovedMessage,
} from "../messages";

export function createInteractionCreateHandler(
  watchService: WatchService,
): (interaction: Interaction) => Promise<void> {
  return async function onInteractionCreate(interaction: Interaction): Promise<void> {
    if (interaction.isAutocomplete()) {
      if (interaction.commandName === "watch") await handleAutocomplete(interaction, watchService);
      return;
    }
    if (!interaction.isChatInputCommand() || interaction.commandName !== "watch") return;
    metrics.increment(`command.watch.${interaction.options.getSubcommand()}`);
    try {
      await handleWatch(interaction, watchService);
    } catch (error) {
      metrics.increment("command.errors");
      const message =
        error instanceof WatchServiceError
          ? error.message
          : `コマンドの実行中にエラーが発生しました: ${errorText(error)}`;
      logger.error("Command execution failed", { error });
      try {
        await respondError(interaction, message);
      } catch (replyError) {
        logger.error("Failed to send error message", { replyError });
      }
    }
  };
}

async function handleAutocomplete(
  interaction: AutocompleteInteraction,
  watchService: WatchService,
): Promise<void> {
  const focused = interaction.options.getFocused(true);
  if (focused.name !== "account" || interaction.guildId === null) {
    await interaction.respond([]);
    return;
  }
  try {
    const suggestions = watchService.suggestTargets(interaction.guildId, focused.value);
    await interaction.respond(watchAutocompleteChoices(suggestions));
  } catch (error) {
    logger.warn("Autocomplete failed", { error });
    await interaction.respond([]).catch(() => undefined);
  }
}

export function watchAutocompleteChoices(
  suggestions: readonly WatchSuggestion[],
): Array<{ name: string; value: string }> {
  return suggestions.map((suggestion) => ({
    name: watchTargetLabel(suggestion).slice(0, 100),
    value: watchTargetValue(suggestion.userId),
  }));
}

/** エラーを本人だけに知らせる。 */
async function respondError(
  interaction: ChatInputCommandInteraction,
  detail: string,
): Promise<void> {
  const message = { content: errorMessage(detail), flags: MessageFlags.Ephemeral } as const;
  if (!interaction.deferred && !interaction.replied) {
    await interaction.reply(message);
    return;
  }
  // 追加は公開メッセージとして defer しているため、失敗時は空の公開応答を消して本人にだけ知らせる
  if (!interaction.replied) await interaction.deleteReply();
  await interaction.followUp(message);
}

async function handleWatch(
  interaction: ChatInputCommandInteraction,
  watchService: WatchService,
): Promise<void> {
  const { guildId } = interaction;
  if (guildId === null) {
    await respondError(interaction, "このコマンドはサーバー内でのみ使用できます。");
    return;
  }
  const subcommand = interaction.options.getSubcommand();
  if (subcommand === "list") {
    await handleList(interaction, watchService, guildId);
    return;
  }
  if (subcommand === "domain") {
    await handleDomain(interaction, watchService, guildId);
    return;
  }

  const account = interaction.options.getString("account", true);
  const channel = resolveChannel(interaction, guildId);
  if (channel === null) {
    await respondError(interaction, "投稿先チャンネルを特定できません。");
    return;
  }
  if (subcommand === "add") await handleAdd(interaction, watchService, guildId, account, channel);
  if (subcommand === "remove") await handleRemove(interaction, watchService, account, channel.id);
}

/** 投稿先のチャンネル。このサーバーのチャンネルでなければ null を返す。 */
function resolveChannel(interaction: ChatInputCommandInteraction, guildId: string) {
  const channel = interaction.options.getChannel("channel") ?? interaction.channel;
  if (channel === null || !("guildId" in channel) || channel.guildId !== guildId) return null;
  return channel;
}

async function handleList(
  interaction: ChatInputCommandInteraction,
  watchService: WatchService,
  guildId: string,
): Promise<void> {
  const messages = watchListMessage({
    routes: watchService.list(guildId),
    linkDomain: watchService.getLinkDomain(guildId),
  });
  await interaction.reply({
    content: messages[0]!,
    flags: MessageFlags.Ephemeral,
    allowedMentions: { parse: [] },
  });
  // 並び順のまま読ませるため、続きは並行送信せず 1 通ずつ追送する。
  for (const content of messages.slice(1)) {
    await interaction.followUp({
      content,
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  }
}

async function handleDomain(
  interaction: ChatInputCommandInteraction,
  watchService: WatchService,
  guildId: string,
): Promise<void> {
  const requested = interaction.options.getString("domain");
  if (requested === null) {
    await interaction.reply({
      content: linkDomainMessage(watchService.getLinkDomain(guildId), false),
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  if (!isLinkDomain(requested)) {
    await respondError(interaction, "対応していないドメインです。");
    return;
  }
  watchService.setLinkDomain(guildId, requested);
  await interaction.reply({ content: linkDomainMessage(requested, true) });
}

async function handleAdd(
  interaction: ChatInputCommandInteraction,
  watchService: WatchService,
  guildId: string,
  account: string,
  channel: NonNullable<ReturnType<typeof resolveChannel>>,
): Promise<void> {
  // X 側の設定に数秒かかるため先に defer する。追加はサーバーの他のメンバーにも見える公開応答にする。
  await interaction.deferReply();
  const me = interaction.guild?.members.me ?? null;
  const permissions =
    me === null || !("permissionsFor" in channel) ? null : channel.permissionsFor(me);
  if (permissions !== null) {
    // スレッドの権限は親チャンネルから継承するが、スレッドの中では SendMessages は効かない。
    const [send, sendLabel] = channel.isThread()
      ? [PermissionFlagsBits.SendMessagesInThreads, "スレッドでの送信権限"]
      : [PermissionFlagsBits.SendMessages, "送信権限"];
    if (!permissions.has([PermissionFlagsBits.ViewChannel, send])) {
      await respondError(
        interaction,
        `<#${channel.id}> に Bot の閲覧権限と${sendLabel}がありません。`,
      );
      return;
    }
  }
  const kinds: Partial<RouteKinds> = {};
  for (const kind of POST_KINDS) {
    const value = interaction.options.getBoolean(kind);
    if (value !== null) kinds[kind] = value;
  }
  const requestedMedia = interaction.options.getString("media");
  if (requestedMedia !== null && !isMediaFilter(requestedMedia)) {
    await respondError(interaction, "対応していないメディアの絞り込みです。");
    return;
  }
  const result = await watchService.add({
    handle: account,
    guildId,
    channelId: channel.id,
    requestedBy: interaction.user.id,
    kinds,
    ...(requestedMedia === null ? {} : { mediaFilter: requestedMedia }),
  });
  await interaction.editReply({
    content: watchAddedMessage({
      userId: result.target.userId,
      handle: result.target.handle,
      displayName: result.target.displayName,
      channelId: channel.id,
      kinds: result.route.kinds,
      mediaFilter: result.route.mediaFilter,
      created: result.created,
    }),
    allowedMentions: { parse: [] },
  });
}

async function handleRemove(
  interaction: ChatInputCommandInteraction,
  watchService: WatchService,
  account: string,
  channelId: string,
): Promise<void> {
  const result = watchService.remove({ handle: account, channelId });
  const content = result.removed
    ? watchRemovedMessage({
        userId: result.userId,
        handle: result.handle,
        displayName: result.displayName,
        channelId,
      })
    : errorMessage("該当する監視対象と投稿先の組はありません。");
  await interaction.reply({
    content,
    ...(result.removed ? {} : { flags: MessageFlags.Ephemeral }),
    allowedMentions: { parse: [] },
  });
}
