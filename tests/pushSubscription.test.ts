import { describe, expect, spyOn, test } from "bun:test";

import * as autopush from "../src/autopush/client";
import { ensurePushSubscription } from "../src/services/pushSubscription";
import { getRecentLogs } from "../src/utils/logger";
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
  options: { signal?: AbortSignal; renew?: boolean } = {},
) {
  return ensurePushSubscription(context, context.receivers.getById(receiverId)!, {
    renew: options.renew ?? false,
    signal: options.signal ?? new AbortController().signal,
    fetchImplementation: ((_input: unknown, init: RequestInit) =>
      respond(init)) as unknown as typeof fetch,
  });
}

describe("Web Push の購読の用意", () => {
  test("X への登録が通ったら時刻とやり取りを保存し、次からは X を呼ばない", async () => {
    const context = createTestContext();
    try {
      const id = addSubscribedReceiver(context);
      const bodies: unknown[] = [];
      const respond = async (init: RequestInit) => {
        bodies.push(JSON.parse(String(init.body)));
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
      expect(bodies).toEqual([
        {
          push_device_info: expect.objectContaining({
            token: "https://push.example/1",
            encryption_key1: "p256dh",
            encryption_key2: "secret",
          }),
        },
      ]);
      expect(getRecentLogs({ level: "info", lines: 1 })[0]).toContain(
        'Web Push subscription registered with X {"receiver":"receiver-a"}',
      );
    } finally {
      context.db.close();
    }
  });

  test("X に拒否されたら応答ごと保存して投げ直し、未登録のままにする", async () => {
    const context = createTestContext();
    try {
      const id = addSubscribedReceiver(context);

      const failure = register(context, id, async () => new Response("denied", { status: 403 }));

      const error = await failure.catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(XPushRegistrationError);
      expect(error).toMatchObject({ result: { status: 403 } });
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
        { signal: controller.signal },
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

  test("やり取りを保存できなかったら、登録済みにしない", async () => {
    const context = createTestContext();
    try {
      const id = addSubscribedReceiver(context);
      spyOn(context.exchanges, "record").mockImplementation(() => {
        throw new Error("disk full");
      });

      await expect(register(context, id, async () => new Response("{}"))).rejects.toThrow(
        "disk full",
      );
      expect(context.receivers.getById(id)?.push?.registeredAt).toBeNull();
    } finally {
      context.db.close();
    }
  });

  test("購読が無いときと取り直しを頼まれたときは、AutoPush から購読を取って X へ登録する", async () => {
    const context = createTestContext();
    let issued = 0;
    const registerAutopush = spyOn(autopush, "registerAutopush").mockImplementation(async () => {
      issued += 1;
      return {
        uaid: `uaid-${issued}`,
        channelId: `channel-${issued}`,
        endpoint: `https://push.example/new-${issued}`,
      };
    });
    try {
      const id = addReceiver(context);
      const tokens: unknown[] = [];
      const respond = async (init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as { push_device_info: { token: string } };
        tokens.push(body.push_device_info.token);
        return new Response("{}");
      };

      const first = await register(context, id, respond);
      await register(context, id, respond);
      const renewed = await register(context, id, respond, { renew: true });

      expect(tokens).toEqual(["https://push.example/new-1", "https://push.example/new-2"]);
      expect(first).toMatchObject({
        authVerified: true,
        receiver: { push: { session: { uaid: "uaid-1", channelId: "channel-1" } } },
      });
      expect(renewed).toMatchObject({
        authVerified: true,
        receiver: { push: { session: { uaid: "uaid-2", channelId: "channel-2" } } },
      });
      expect(renewed.receiver.push?.registeredAt).toEqual(expect.any(String));
      expect(renewed.receiver.push?.keys.publicKey).not.toBe(first.receiver.push?.keys.publicKey);
      expect(context.receivers.getById(id)).toEqual(renewed.receiver);
    } finally {
      registerAutopush.mockRestore();
      context.db.close();
    }
  });
});
