import { describe, expect, spyOn, test } from "bun:test";
import { setImmediate } from "node:timers/promises";

import { ActivityType, type ResponseLike } from "discord.js";

import packageJson from "../package.json";
import { createBotClient } from "../src/bot/client";

describe("Discord クライアントの初期設定", () => {
  test("401 を受けた後も別の投稿先への要求と再送が Discord に届く", async () => {
    const client = createBotClient();
    client.token = crypto.randomUUID();
    client.rest.setToken(client.token);
    const request = spyOn(client.rest.options, "makeRequest")
      .mockResolvedValue(new Response(null, { status: 204 }) as ResponseLike)
      .mockResolvedValueOnce(
        Response.json({ message: "Unauthorized", code: 0 }, { status: 401 }) as ResponseLike,
      );
    try {
      const send = (id: string) => client.rest.post(`/channels/${id}/messages`);
      await expect(send("1")).rejects.toMatchObject({ status: 401 });
      await setImmediate();
      await send("2");
      await send("1");
      expect(request).toHaveBeenCalledTimes(3);
      for (const [, options] of request.mock.calls) {
        expect(options.headers).toMatchObject({ Authorization: `Bot ${client.token}` });
      }
    } finally {
      request.mockRestore();
      await client.destroy();
    }
  });

  test("再 IDENTIFY でも復元されるようにバージョン表示を ClientOptions に持たせる", () => {
    const client = createBotClient();

    expect(client.options.presence?.activities).toEqual([
      { name: `v${packageJson.version}`, type: ActivityType.Watching },
    ]);
  });
});
