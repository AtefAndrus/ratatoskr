import { describe, expect, test } from "bun:test";

import { addReceiver, createTestContext } from "./helpers/database";

describe("受信アカウントの認証情報", () => {
  test("空の値では登録も更新もせず、前の認証情報を残す", () => {
    const context = createTestContext();
    try {
      const id = addReceiver(context);
      const before = context.receivers.getById(id);
      for (const credentials of [
        { authToken: "", csrfToken: "new" },
        { authToken: "new", csrfToken: " " },
      ]) {
        expect(() => context.receivers.add("receiver-b", credentials)).toThrow("空にできません");
        expect(() => context.receivers.updateCredentials("receiver-a", credentials)).toThrow(
          "空にできません",
        );
      }
      expect(context.receivers.listEnabled()).toEqual([before!]);
    } finally {
      context.db.close();
    }
  });

  test("更新では前後の空白を除いて置き換え、該当が無ければ false を返す", () => {
    const context = createTestContext();
    try {
      const id = addReceiver(context);
      const credentials = { authToken: " next-auth ", csrfToken: " next-csrf " };

      expect(context.receivers.updateCredentials("receiver-a", credentials)).toBe(true);
      expect(context.receivers.updateCredentials("missing", credentials)).toBe(false);
      expect(context.receivers.getById(id)?.credentials).toMatchObject({
        authToken: "next-auth",
        csrfToken: "next-csrf",
      });
    } finally {
      context.db.close();
    }
  });

  test("購読の保存、有効の切り替え、削除は、ほかの受信アカウントを変えない", () => {
    const context = createTestContext();
    try {
      const changed = addReceiver(context, "a");
      const other = addReceiver(context, "b");
      const readOther = () => ({
        record: context.receivers.getById(other),
        summary: context.receivers.listSummaries().find(({ id }) => id === other),
      });
      const before = readOther();

      context.receivers.savePushSubscription(
        context.receivers.getById(changed)!,
        { uaid: "uaid", channelId: "channel", endpoint: "https://push.example/1" },
        { privateKeyJwk: {}, publicKey: "p256dh", authSecret: "secret" },
      );
      context.receivers.markPushRegistered(
        context.receivers.getById(changed)!,
        "2026-09-05T00:00:00.000Z",
      );
      context.receivers.setEnabled("a", false);
      expect(readOther()).toEqual(before);

      context.receivers.remove("a");
      expect(readOther()).toEqual(before);
    } finally {
      context.db.close();
    }
  });
});
