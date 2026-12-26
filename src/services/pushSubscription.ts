import { registerAutopush } from "../autopush/client";
import type { ExchangeRepository } from "../db/repositories/exchanges";
import type { ReceiverRecord, ReceiverRepository } from "../db/repositories/receivers";
import { errorText } from "../utils/errorText";
import { logger } from "../utils/logger";
import { generateWebPushKeys } from "../webpush/keys";
import {
  PUSH_REGISTRATION_URL,
  registerXPushSubscription,
  XPushRegistrationError,
  type XPushRegistrationResult,
} from "../x/pushRegistration";

export interface PushSubscriptionDependencies {
  receivers: ReceiverRepository;
  exchanges: ExchangeRepository;
}

/**
 * 受信アカウントの Web Push の購読を用意し、X へ登録する。
 * `renew` を渡すと、保存済みの購読を捨てて AutoPush から取り直す。
 * `authVerified` は X へ登録要求を出して通った場合だけ立つ。
 * 既に登録済みで X を呼ばなかった回まで認証の成功に数えると、切れた資格情報が回復扱いになる。
 */
export async function ensurePushSubscription(
  deps: PushSubscriptionDependencies,
  receiver: ReceiverRecord,
  options: { renew: boolean; signal: AbortSignal; fetchImplementation?: typeof fetch },
): Promise<{ receiver: ReceiverRecord; authVerified: boolean }> {
  let current = receiver;
  let authVerified = false;
  if (current.push === null || options.renew) {
    const keys = await generateWebPushKeys();
    const session = await registerAutopush();
    if (!deps.receivers.savePushSubscription(current, session, keys)) {
      throw new Error("受信アカウントが削除されたか、入れ替わりました");
    }
    current = deps.receivers.getById(current.id)!;
    logger.info("AutoPush subscription created", { receiver: current.label });
  }
  if (current.push!.registeredAt === null) {
    await registerWithX(deps, current, options.signal, options.fetchImplementation);
    authVerified = true;
    current = deps.receivers.getById(current.id)!;
    logger.info("Web Push subscription registered with X", { receiver: current.label });
  }
  return { receiver: current, authVerified };
}

async function registerWithX(
  deps: PushSubscriptionDependencies,
  receiver: ReceiverRecord,
  signal: AbortSignal,
  fetchImplementation?: typeof fetch,
): Promise<void> {
  const push = receiver.push!;
  const recordExchange = (result: XPushRegistrationResult | null, error: string | null): void => {
    deps.exchanges.record({
      source: "x_push_registration",
      receiverId: receiver.id,
      occurredAt: result?.requestedAt ?? new Date().toISOString(),
      method: "POST",
      url: PUSH_REGISTRATION_URL,
      requestSummaryJson: JSON.stringify({ receiver: receiver.label, secrets: "redacted" }),
      responseStatus: result?.status ?? null,
      responseText: result?.responseText ?? null,
      error,
    });
  };
  let registered: boolean;
  try {
    const result = await registerXPushSubscription(
      receiver.credentials,
      push.session,
      push.keys,
      fetchImplementation,
      signal,
    );
    recordExchange(result, null);
    registered = deps.receivers.markPushRegistered(receiver, result.requestedAt);
  } catch (error) {
    recordExchange(error instanceof XPushRegistrationError ? error.result : null, errorText(error));
    throw error;
  }
  if (!registered) throw new Error("受信アカウントが削除されたか、入れ替わりました");
}
