import type { TargetRecord } from "../db/repositories/targets";
import type { ParsedXNotification } from "../notification/parser";

export interface NotificationSource {
  target: TargetRecord;
  isRepost: boolean;
}

/**
 * 通知を起こした監視対象と、リポストかどうかを決める。決められなければ null を返し、Discord へは送らない。
 *
 * 通知にあるのは表示名と、URL の投稿者のユーザー名だけで、どちらも別のアカウントと重なりうる。
 * 名前だけで 1 つに決まらないときは、投稿者をユーザー ID で確認する。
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
  const named = targets.filter(
    (target) => target.displayName === notificationTitle || target.handle === authorHandle,
  );
  if (named.length === 0) return null;
  const isRepost = tagPostId !== null && tagPostId !== postId;
  const titled = findSoleTarget(targets, notificationTitle);
  if (titled !== null) {
    if (isRepost) return { target: titled, isRepost };
    if (authorHandle === titled.handle || (authorHandle === null && tagPostId !== null)) {
      return { target: titled, isRepost };
    }
  }
  const authorUserId = await lookUpAuthor(tagPostId ?? postId);
  if (authorUserId === null) return null;
  const author = targets.find((target) => target.userId === authorUserId);
  if (author !== undefined) return { target: author, isRepost };
  // tag が無いと通知を起こした投稿が分からないので、監視対象でない投稿者の投稿は、表示名の対象のリポストとみなす。
  return tagPostId === null && titled !== null ? { target: titled, isRepost: true } : null;
}

/**
 * 表示名が 1 つの監視対象だけに一致すれば返す。
 * 同じユーザー名の監視対象がほかにあれば、どちらかの名前が古く、表示名も信用できないので返さない。
 */
function findSoleTarget(
  targets: readonly TargetRecord[],
  displayName: string | null,
): TargetRecord | null {
  const [target, ...others] = targets.filter((candidate) => candidate.displayName === displayName);
  if (target === undefined || others.length > 0) return null;
  const sharesHandle = targets.some(
    (candidate) => candidate !== target && candidate.handle === target.handle,
  );
  return sharesHandle ? null : target;
}
