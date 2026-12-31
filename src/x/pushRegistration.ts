import type { AutopushSession } from "../autopush/protocol";
import type { WebPushKeys } from "../webpush/keys";
import { type XSessionCredentials, xSessionHeaders } from "./credentials";
import { requestSignal } from "./requestSignal";

export const PUSH_REGISTRATION_URL = "https://x.com/i/api/1.1/notifications/settings/login.json";

export interface XPushRegistrationResult {
  requestedAt: string;
  status: number;
  responseText: string;
}

export async function registerXPushSubscription(
  credentials: XSessionCredentials,
  session: AutopushSession,
  keys: WebPushKeys,
  fetchImplementation: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<XPushRegistrationResult> {
  const requestedAt = new Date().toISOString();
  const response = await fetchImplementation(PUSH_REGISTRATION_URL, {
    redirect: "error",
    method: "POST",
    signal: requestSignal(signal),
    headers: { ...xSessionHeaders(credentials), "Content-Type": "application/json" },
    body: JSON.stringify({
      push_device_info: {
        os_version: "Linux/Firefox",
        udid: "Linux/Firefox",
        env: 3,
        locale: "ja",
        protocol_version: 1,
        token: session.endpoint,
        encryption_key1: keys.publicKey,
        encryption_key2: keys.authSecret,
      },
    }),
  });
  const responseText = await response.text();
  const result = { requestedAt, status: response.status, responseText };
  if (!response.ok) {
    throw new XPushRegistrationError(result);
  }
  return result;
}

export class XPushRegistrationError extends Error {
  constructor(readonly result: XPushRegistrationResult) {
    super(`XへのWeb Push登録が失敗しました: HTTP ${result.status}`);
  }
}
