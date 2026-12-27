import { describe, expect, test } from "bun:test";

import { WebPushPipeline } from "../src/pipeline/webpushPipeline";
import { DeliveryService } from "../src/services/deliveryService";
import {
  addReceiver,
  addTarget,
  createRecordingSender,
  createTestContext,
  recentPostId,
} from "./helpers/database";
import { flushPromises } from "./helpers/timers";
import {
  DRAFT_04_KEYS,
  DRAFT_04_MESSAGE,
  encryptAes128Gcm,
  RFC_8291_CIPHERTEXT,
  RFC_8291_KEYS,
} from "./helpers/webpush";

describe("WebPushPipeline", () => {
  test("復号結果と解析結果を保存し、ACK コードを返す", async () => {
    const context = createTestContext();
    try {
      const receiverId = addReceiver(context);
      const pipeline = new WebPushPipeline({
        notifications: context.notifications,
        targets: context.targets,
        delivery: new DeliveryService(context.routes, context.deliveries, createRecordingSender()),
      });
      const base = {
        rawText: "{}",
        channelId: "channel",
        version: "1",
        headers: { encoding: "aes128gcm" },
      };

      expect(
        await pipeline.process({
          receiverId,
          keys: RFC_8291_KEYS,
          notification: { ...base, data: null },
        }),
      ).toBe(100);
      expect(
        await pipeline.process({
          receiverId,
          keys: RFC_8291_KEYS,
          notification: { ...base, data: "AAAA" },
        }),
      ).toBe(101);
      expect(
        await pipeline.process({
          receiverId,
          keys: RFC_8291_KEYS,
          notification: { ...base, data: RFC_8291_CIPHERTEXT },
        }),
      ).toBe(100);

      const stored = context.notifications.listRecent(10);
      expect(stored.map((notification) => notification.notificationKind)).toEqual([
        "malformed",
        "malformed",
        "other",
      ]);
      expect(stored[0]?.decryptedText).toBe("When I grow up, I want to be a watermelon");
      expect(stored[1]?.parseError).not.toBeNull();
      expect(stored[1]?.decryptedText).toBeNull();
    } finally {
      context.db.close();
    }
  });

  test("aesgcm の通知を、ヘッダー名と区切りの書き方によらず復号する", async () => {
    const { ciphertext, salt, senderPublicKey } = DRAFT_04_MESSAGE;
    const variants: Array<Record<string, string>> = [
      {
        encoding: "aesgcm",
        encryption: `salt=${salt}`,
        crypto_key: `dh=${senderPublicKey};p256ecdsa=unused`,
      },
      {
        Encoding: "aesgcm",
        Encryption: `keyid=p256dh;salt="${salt}"`,
        "Crypto-Key": `p256ecdsa=unused,dh=${senderPublicKey}`,
      },
    ];
    for (const headers of variants) {
      const { code, stored } = await processAesGcm(ciphertext, headers);
      expect(code).toBe(100);
      expect(stored?.decryptedText).toBe("I am the walrus");
    }
  });

  test("aesgcm の通知に salt か dh が無ければ、足りない値を記録して復号の失敗を返す", async () => {
    const { ciphertext, salt, senderPublicKey } = DRAFT_04_MESSAGE;
    for (const [headers, missing] of [
      [{ encoding: "aesgcm", crypto_key: `dh=${senderPublicKey}` }, "salt"],
      [{ encoding: "aesgcm", encryption: `salt=${salt}` }, "dh"],
    ] as const) {
      const { code, stored } = await processAesGcm(ciphertext, headers);
      expect(code).toBe(101);
      expect(stored?.parseError).toContain(`${missing} がありません`);
    }
  });

  test("Discord の応答を待たずに通知の処理を終える", async () => {
    const context = createTestContext();
    try {
      const receiverId = addReceiver(context);
      const targetId = addTarget(context);
      context.routes.add({ targetId, guildId: "g", channelId: "c" });
      const gate = Promise.withResolvers<void>();
      const pipeline = new WebPushPipeline({
        notifications: context.notifications,
        targets: context.targets,
        delivery: new DeliveryService(context.routes, context.deliveries, {
          sendPostUrl: async () => {
            await gate.promise;
            throw new Error("Discord down");
          },
        }),
      });
      // 投稿先を作った時刻より前の投稿は送られない
      const postId = recentPostId(1_000);
      const payload = JSON.stringify({
        data: { title: "example", uri: `/example/status/${postId}`, tag: `tweet-${postId}` },
      });

      const notify = async (version: string) =>
        await pipeline.process({
          receiverId,
          keys: RFC_8291_KEYS,
          notification: {
            rawText: "{}",
            channelId: "channel",
            version,
            headers: { encoding: "aes128gcm" },
            data: await encryptAes128Gcm(payload, RFC_8291_KEYS),
          },
        });
      expect(await notify("1")).toBe(100);
      expect(await notify("2")).toBe(100);
      expect(context.deliveries.queueCounts().sending).toBe(1);
      gate.resolve();
      await flushPromises();
      expect(context.deliveries.queueCounts().failed).toBe(1);
    } finally {
      context.db.close();
    }
  });
});

async function processAesGcm(data: string, headers: Record<string, string>) {
  const context = createTestContext();
  try {
    const pipeline = new WebPushPipeline({
      notifications: context.notifications,
      targets: context.targets,
      delivery: null,
    });
    const code = await pipeline.process({
      receiverId: addReceiver(context),
      keys: DRAFT_04_KEYS,
      notification: { rawText: "{}", channelId: "channel", version: "1", data, headers },
    });
    return { code, stored: context.notifications.listRecent(1)[0] };
  } finally {
    context.db.close();
  }
}
