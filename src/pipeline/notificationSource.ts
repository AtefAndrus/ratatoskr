import type { TargetRecord } from "../db/repositories/targets";
import type { ParsedXNotification } from "../notification/parser";

export interface NotificationSource {
  target: TargetRecord;
  isRepost: boolean;
}

/**
 * 通知を起こした監視対象と、リポストかどうかを決める。決められなければ null を返し、Discord へは送らない。
 * 定期の取得が同じ投稿を見つければ、そのときに送られる。
 *
 * 通知にあるのは表示名と、URL の投稿者のユーザー名だけで、どちらも別のアカウントと重なりうる。
 * 名前だけで 1 つに決まらないときは、通知を起こした投稿の投稿者をユーザー ID で確認する。
 * `targets` には無効な監視対象も渡す。X 側のフォローは残り、通知が届き続けるためである。
 */
export async function resolveNotificationSource(
  targets: readonly TargetRecord[],
  notification: Pick<
    ParsedXNotification,
    "postId" | "tagPostId" | "authorHandle" | "notificationTitle"
  >,
  lookUpAuthor: (postId: string) => Promise<string | null>,
): Promise<NotificationSource | null> {
  const { postId, tagPostId, authorHandle, notificationTitle } = notification;
  if (postId === null) return null;
  const titled = targets.filter((target) => target.displayName === notificationTitle);
  const sole = titled.length === 1 ? titled[0]! : null;
  const isRepost = tagPostId !== null && tagPostId !== postId;
  if (sole !== null) {
    if (isRepost) return { target: sole, isRepost };
    if (authorHandle === null || authorHandle === sole.handle) {
      return { target: sole, isRepost: false };
    }
  }
  if (titled.length === 0 && !targets.some((target) => target.handle === authorHandle)) return null;
  if (tagPostId === null) {
    // tag が無いと通知を起こした投稿が分からず、URL の投稿者が表示名の対象かどうかしか確認できない。
    if (sole === null) return null;
    const authorUserId = await lookUpAuthor(postId);
    return authorUserId === null ? null : { target: sole, isRepost: authorUserId !== sole.userId };
  }
  const sourceUserId = await lookUpAuthor(tagPostId);
  const target = targets.find((candidate) => candidate.userId === sourceUserId);
  return target === undefined ? null : { target, isRepost };
}
