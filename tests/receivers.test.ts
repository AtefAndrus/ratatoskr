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
});
