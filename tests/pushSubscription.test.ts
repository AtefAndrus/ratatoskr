import { describe, expect, test } from "bun:test";

import { ensurePushSubscription } from "../src/services/pushSubscription";
import { XPushRegistrationError } from "../src/x/pushRegistration";
import { addReceiver, createTestContext, type TestContext } from "./helpers/database";

const LOGIN_URL = "https://x.com/i/api/1.1/notifications/settings/login.json";

function addSubscribedReceiver(context: TestContext): number {
  const id = addReceiver(context);
  context.receivers.savePushSubscription(
    id,
    { uaid: "uaid", channelId: "channel", endpoint: "https://push.example/1" },
    { privateKeyJwk: {}, publicKey: "p256dh", authSecret: "secret" },
  );
  return id;
}

function register(
  context: TestContext,
  receiverId: number,
  respond: (init: RequestInit) => Promise<Response>,
  signal = new AbortController().signal,
) {
  return ensurePushSubscription(context, context.receivers.getById(receiverId)!, {
    renew: false,
    signal,
    fetchImplementation: ((_input: unknown, init: RequestInit) =>
      respond(init)) as unknown as typeof fetch,
  });
}

describe("Web Push の購読の用意", () => {
  test("X への登録が通ったら時刻とやり取りを保存し、次からは X を呼ばない", async () => {
    const context = createTestContext();
    try {
      const id = addSubscribedReceiver(context);
      let requests = 0;
      const respond = async () => {
        requests += 1;
        return new Response('{"ok":true}');
      };

      const first = await register(context, id, respond);

      expect(first.authVerified).toBe(true);
      expect(first.receiver.push?.registeredAt).toEqual(expect.any(String));
      expect(context.exchanges.listRecent(10)).toEqual([
        {
          id: 1,
          source: "x_push_registration",
          receiverId: id,
          occurredAt: expect.any(String),
          method: "POST",
          url: LOGIN_URL,
          requestSummaryJson: '{"receiver":"receiver-a","secrets":"redacted"}',
          responseStatus: 200,
          responseText: '{"ok":true}',
          error: null,
        },
      ]);

      expect(context.exchanges.listRecent(10)[0]?.occurredAt).toBe(
        first.receiver.push?.registeredAt ?? "",
      );

      const second = await register(context, id, respond);

      expect(second.authVerified).toBe(false);
      expect(second.receiver.push?.registeredAt).toBe(first.receiver.push?.registeredAt);
      expect(requests).toBe(1);
    } finally {
      context.db.close();
    }
  });

  test("X に拒否されたら応答ごと保存して投げ直し、未登録のままにする", async () => {
    const context = createTestContext();
    try {
      const id = addSubscribedReceiver(context);

      const failure = register(context, id, async () => new Response("denied", { status: 403 }));

      await expect(failure).rejects.toBeInstanceOf(XPushRegistrationError);
      expect(context.exchanges.listRecent(10)).toMatchObject([
        {
          source: "x_push_registration",
          receiverId: id,
          url: LOGIN_URL,
          responseStatus: 403,
          responseText: "denied",
          error: "XへのWeb Push登録が失敗しました: HTTP 403",
        },
      ]);
      expect(context.receivers.getById(id)?.push?.registeredAt).toBeNull();
    } finally {
      context.db.close();
    }
  });

  test("応答が返らなかった登録も保存し、停止の指示を要求へ渡す", async () => {
    const context = createTestContext();
    try {
      const id = addSubscribedReceiver(context);
      const controller = new AbortController();

      const failure = register(
        context,
        id,
        async (init) => {
          controller.abort();
          expect(init.signal?.aborted).toBe(true);
          throw new Error("connection reset");
        },
        controller.signal,
      );

      await expect(failure).rejects.toThrow("connection reset");
      expect(context.exchanges.listRecent(10)).toMatchObject([
        {
          source: "x_push_registration",
          occurredAt: expect.any(String),
          responseStatus: null,
          responseText: null,
          error: "connection reset",
        },
      ]);
      expect(context.receivers.getById(id)?.push?.registeredAt).toBeNull();
    } finally {
      context.db.close();
    }
  });
});
