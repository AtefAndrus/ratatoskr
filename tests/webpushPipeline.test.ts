import { describe, expect, test } from "bun:test";

import { WebPushPipeline } from "../src/pipeline/webpushPipeline";
import { DeliveryService } from "../src/services/deliveryService";
import { addReceiver, createRecordingSender, createTestContext } from "./helpers/database";
import { RFC_8291_CIPHERTEXT, RFC_8291_KEYS } from "./helpers/webpush";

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
});
