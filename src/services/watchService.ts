import { parseHandleInput } from "../db/handle";
import type { GuildSettingsRepository } from "../db/repositories/guildSettings";
import type { ReceiverRecord, ReceiverRepository } from "../db/repositories/receivers";
import type { RouteRecord, RouteRepository, RouteWithTarget } from "../db/repositories/routes";
import type { NewTarget, TargetRecord, TargetRepository } from "../db/repositories/targets";
import type { LinkDomain } from "../linkDomain";
import type { MediaFilter } from "../mediaFilter";
import type { RouteKinds } from "../postKinds";
import { errorText } from "../utils/errorText";
import { logger } from "../utils/logger";
import { TargetUserMismatchError } from "../x/targetNotifications";
import type { ReceiverSupervisor } from "./receiverSupervisor";

export interface WatchAddInput {
  /** X のアカウント名か URL、または候補の値。 */
  handle: string;
  guildId: string;
  channelId: string;
  requestedBy?: string;
  kinds?: Partial<RouteKinds>;
  mediaFilter?: MediaFilter;
}

export interface WatchAddResult {
  target: TargetRecord;
  route: RouteRecord;
  created: boolean;
  configuredBy: string;
}

export type WatchRemoveResult =
  | { removed: false; targetDisabled: false }
  | {
      removed: true;
      targetDisabled: boolean;
      userId: string;
      handle: string;
      displayName: string;
    };

export class WatchServiceError extends Error {}

/** 候補の値。ユーザー名では、別のアカウントに移った後に対象を 1 つに決められない。 */
export function watchTargetValue(userId: string): string {
  return `user:${userId}`;
}

/** 候補の値のほか、Bot が応答に出すユーザー ID の URL も貼り戻せるようにする。 */
function parseWatchTargetValue(value: string): string | null {
  return /^(?:user:|https:\/\/x\.com\/i\/user\/)(\d+)$/.exec(value.trim())?.[1] ?? null;
}

/** 候補の名前。同じユーザー名の候補が並ぶときだけ、区別のためにユーザー ID を添える。 */
export function watchTargetLabel(suggestion: WatchSuggestion): string {
  const id = suggestion.sharesHandle ? ` [${suggestion.userId}]` : "";
  return `@${suggestion.handle}${id} (${suggestion.displayName})`;
}

const WATCH_TARGET_LABEL = /^(@?[a-z0-9_]{1,15})(?: \[(\d+)\])? \((.+)\)$/i;

export interface WatchSuggestion {
  userId: string;
  handle: string;
  displayName: string;
  sharesHandle: boolean;
}

export function removeWatchRoute(
  targets: TargetRepository,
  routes: RouteRepository,
  targetId: number,
  channelId: string,
) {
  return targets.unregister(targetId, () => ({
    removed: routes.remove(targetId, channelId),
    remaining: routes.countByTarget(targetId),
  }));
}

/**
 * /watch コマンドの実体。監視対象の X 側設定、監視対象の登録、経路の追加削除をまとめる。
 * 監視対象と投稿先チャンネルは n:m で、同じ対象を複数チャンネルへ、同じチャンネルへ複数対象を流せる。
 */
export class WatchService {
  constructor(
    private readonly receivers: ReceiverRepository,
    private readonly targets: TargetRepository,
    private readonly routes: RouteRepository,
    private readonly supervisor: Pick<ReceiverSupervisor, "configureTarget" | "requestReconcile">,
    private readonly guildSettings: GuildSettingsRepository,
  ) {}

  async add(input: WatchAddInput): Promise<WatchAddResult> {
    const { handle, expectedUserId } = this.resolveAddInput(input.handle);
    const receivers = this.receivers.listEnabled();
    if (receivers.length === 0) {
      throw new WatchServiceError(
        "受信用の X アカウントが登録されていません。CLI の receiver:add で登録してください。",
      );
    }
    const { configured, receiver } = await this.configureOnX(receivers, handle, expectedUserId);
    const { target, route } = this.saveRoute(configured, receiver, input);
    this.supervisor.requestReconcile();
    logger.info("Watch route added", {
      target: target.handle,
      channelId: input.channelId,
      created: route.created,
      kinds: route.route.kinds,
      mediaFilter: route.route.mediaFilter,
      receiver: receiver.label,
    });
    return { target, ...route, configuredBy: receiver.label };
  }

  private resolveAddInput(value: string): { handle: string; expectedUserId?: string } {
    const userId = parseWatchTargetValue(value);
    if (userId === null) return { handle: parseHandleInput(value) };
    const target = this.targets.getByUserId(userId);
    if (target === null) {
      throw new WatchServiceError(
        "選んだ監視対象が見つかりません。X のアカウント名を入力してください。",
      );
    }
    return { handle: target.handle, expectedUserId: target.userId };
  }

  /** 最初に成功した受信アカウントで X 側の設定と名前の取得を行う。残りは監督ループが追って揃える。 */
  private async configureOnX(
    receivers: readonly ReceiverRecord[],
    handle: string,
    expectedUserId: string | undefined,
  ): Promise<{ configured: NewTarget; receiver: ReceiverRecord }> {
    let lastError: unknown = null;
    for (const receiver of receivers) {
      try {
        const configured = await this.supervisor.configureTarget(receiver, handle, {
          expectedUserId,
        });
        return { configured, receiver };
      } catch (error) {
        lastError = error;
        logger.warn("Target configuration failed on receiver", {
          receiver: receiver.label,
          handle,
          error,
        });
        if (error instanceof TargetUserMismatchError) break;
      }
    }
    throw new WatchServiceError(`X 側の設定に失敗しました: ${errorText(lastError)}`);
  }

  private saveRoute(configured: NewTarget, receiver: ReceiverRecord, input: WatchAddInput) {
    try {
      return this.targets.register(configured, receiver, (target) =>
        this.routes.add({
          targetId: target.id,
          guildId: input.guildId,
          channelId: input.channelId,
          createdBy: input.requestedBy,
          kinds: input.kinds,
          ...(input.mediaFilter === undefined ? {} : { mediaFilter: input.mediaFilter }),
        }),
      );
    } catch (error) {
      logger.error("Watch route could not be saved", { handle: configured.handle, error });
      throw new WatchServiceError(
        `X 側の設定は済みましたが、監視対象と投稿先を保存できませんでした。もう一度実行してください: ${errorText(error)}`,
      );
    }
  }

  remove(input: { handle: string; channelId: string }): WatchRemoveResult {
    const target = this.findTargetToRemove(input.handle);
    if (target === null) return { removed: false, targetDisabled: false };
    // X 側のフォローは解除しない (Web Push の再有効化を速くするため)。
    const { removed, disabled } = removeWatchRoute(
      this.targets,
      this.routes,
      target.id,
      input.channelId,
    );
    if (!removed) return { removed: false, targetDisabled: false };
    logger.info("Watch route removed", { target: target.handle, channelId: input.channelId });
    return {
      removed: true,
      targetDisabled: disabled,
      userId: target.userId,
      handle: target.handle,
      displayName: target.displayName,
    };
  }

  private findTargetToRemove(value: string): TargetRecord | null {
    const label = WATCH_TARGET_LABEL.exec(value);
    const userId = parseWatchTargetValue(value) ?? label?.[2] ?? null;
    if (userId !== null) return this.targets.getByUserId(userId);
    const matched = this.targets.listByHandle(label?.[1] ?? value);
    const [target] = matched;
    if (target === undefined) return null;
    // 指定したチャンネルに片方の投稿先しか無くても決めない。もう一方を外すつもりの入力かもしれないため。
    // 前に表示された候補の名前と表示名が違えば、同じユーザー名を今は別のアカウントが使っているかもしれない。
    if (matched.length > 1 || (label !== null && label[3] !== target.displayName)) {
      throw new WatchServiceError(
        `@${target.handle} の監視対象を 1 つに決められないので、外しませんでした。候補から選んでください。`,
      );
    }
    return target;
  }

  list(guildId: string): RouteWithTarget[] {
    return this.routes.listByGuild(guildId);
  }

  /** /watch remove の autocomplete 用に、このサーバーに経路がある監視対象を入力で絞って返す。 */
  suggestTargets(guildId: string, query: string, limit = 25): WatchSuggestion[] {
    const needle = query.trim().replace(/^@/, "").toLowerCase();
    const targets = new Map(this.routes.listByGuild(guildId).map((route) => [route.userId, route]));
    const owners = Map.groupBy(targets.values(), (target) => target.handle);
    return [...targets.values()]
      .filter(
        (target) =>
          target.handle.includes(needle) || target.displayName.toLowerCase().includes(needle),
      )
      .slice(0, limit)
      .map(({ userId, handle, displayName }) => ({
        userId,
        handle,
        displayName,
        sharesHandle: owners.get(handle)!.length > 1,
      }));
  }

  getLinkDomain(guildId: string): LinkDomain {
    return this.guildSettings.get(guildId).linkDomain;
  }

  setLinkDomain(guildId: string, linkDomain: LinkDomain): void {
    this.guildSettings.setLinkDomain(guildId, linkDomain);
    logger.info("Link domain updated", { guildId, linkDomain });
  }
}
