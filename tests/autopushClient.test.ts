import { describe, expect, test } from "bun:test";

import {
  AutopushUaidChangedError,
  consumeAutopushMessages,
  listenAutopush,
  registerAutopush,
  type AutopushTransport,
} from "../src/autopush/client";
import { withFakeAutopush } from "./helpers/autopushSocket";

class FakeTransport implements AutopushTransport {
  readonly sent: string[] = [];
  readonly sentAt: number[] = [];
  readonly pingedAt: number[] = [];
  now = 0;

  constructor(
    /** 受信する文を順に並べる。null は上限まで何も届かないこと、数値はその時間が過ぎてから次の文が届くことを表す。 */
    private readonly received: Array<string | number | null>,
    private readonly abortAfterReceive: AbortController | null = null,
  ) {}

  send(text: string): void {
    this.sent.push(text);
    this.sentAt.push(this.now);
  }

  ping(): void {
    this.pingedAt.push(this.now);
  }

  async receive(timeoutMs: number): Promise<string | null> {
    if (this.received.length === 0) {
      this.abortAfterReceive?.abort();
      return null;
    }
    const value = this.received.shift()!;
    if (typeof value === "number") {
      this.now += value;
      return await this.receive(timeoutMs - value);
    }
    if (value === null) this.now += timeoutMs;
    return value;
  }
}

const heartbeatOptions = {
  applicationPingIntervalMs: 40,
  webSocketPingIntervalMs: 20,
  responseTimeoutMs: 5,
};

describe("AutoPush接続監視", () => {
  test("WebSocket Pingとは別にアプリケーションPingの応答を確認する", async () => {
    const abortController = new AbortController();
    const socket = new FakeTransport([null, null, "{}"], abortController);

    await consumeAutopushMessages(socket, async () => 100, abortController.signal, {
      ...heartbeatOptions,
      now: () => socket.now,
    });

    expect(socket.pingedAt).toEqual([20]);
    expect(socket.sent).toEqual(["{}"]);
  });

  test("アプリケーションPingへ応答がなければ再接続用のエラーにする", async () => {
    const socket = new FakeTransport([null, null, null]);

    await expect(
      consumeAutopushMessages(socket, async () => 100, undefined, {
        ...heartbeatOptions,
        now: () => socket.now,
      }),
    ).rejects.toThrow("ハートビート応答がタイムアウトしました");
  });

  test("通知を処理して結果コードをACKする", async () => {
    const abortController = new AbortController();
    const rawText = notificationText("42");
    const socket = new FakeTransport([rawText], abortController);

    await consumeAutopushMessages(
      socket,
      async (notification) => {
        expect(notification.rawText).toBe(rawText);
        return 101;
      },
      abortController.signal,
      {
        ...heartbeatOptions,
        now: () => socket.now,
      },
    );

    expect(socket.sent.map((text) => JSON.parse(text))).toEqual([
      {
        messageType: "ack",
        updates: [{ channelID: "channel-1", version: "42", code: 101 }],
      },
    ]);
  });

  test("アプリケーションPingの応答より先に届いた通知も処理してACKする", async () => {
    const abortController = new AbortController();
    const socket = new FakeTransport([null, null, notificationText("7")], abortController);
    const versions: string[] = [];

    await consumeAutopushMessages(
      socket,
      async (notification) => {
        versions.push(notification.version);
        return 100;
      },
      abortController.signal,
      { ...heartbeatOptions, now: () => socket.now },
    );

    expect(versions).toEqual(["7"]);
    expect(socket.sent.map((text) => JSON.parse(text))).toEqual([
      {},
      { messageType: "ack", updates: [{ channelID: "channel-1", version: "7", code: 100 }] },
    ]);
  });

  test("何かを受信したら、次のPingまでの時間をその時刻から数え直す", async () => {
    const abortController = new AbortController();
    const socket = new FakeTransport([15, "{}", null, null, 1, "{}", null], abortController);

    await consumeAutopushMessages(socket, async () => 100, abortController.signal, {
      ...heartbeatOptions,
      now: () => socket.now,
    });

    const receivedAt = 15;
    const respondedAt = receivedAt + 40 + 1;
    expect(socket.pingedAt).toEqual([receivedAt + 20, respondedAt + 20]);
    expect(socket.sentAt).toEqual([receivedAt + 40]);
  });

  test("通知ではない文は、通知と同じ項目があっても処理しない", async () => {
    const abortController = new AbortController();
    const text = notificationText("1").replace('"notification"', '"broadcast"');
    const socket = new FakeTransport([text], abortController);
    let handled = 0;

    await consumeAutopushMessages(
      socket,
      async () => {
        handled += 1;
        return 100;
      },
      abortController.signal,
      { ...heartbeatOptions, now: () => socket.now },
    );

    expect(handled).toBe(0);
    expect(socket.sent).toEqual([]);
  });
});

describe("AutoPushの接続", () => {
  const session = { uaid: "uaid-1", channelId: "channel-1", endpoint: "https://push.example/1" };
  const hello = { messageType: "hello", status: 200, uaid: "uaid-1" };

  test("別のUAIDを返されたら、接続できたと知らせずにUAIDの変更を例外にする", async () => {
    let connected = 0;
    await withFakeAutopush(
      (_message, socket) => socket.receive({ ...hello, uaid: "uaid-2" }),
      async (sockets) => {
        const error = await failureOf(
          listenAutopush(
            session,
            async () => 100,
            undefined,
            () => {
              connected += 1;
            },
          ),
        );

        expect(error).toBeInstanceOf(AutopushUaidChangedError);
        expect(sockets[0]?.closedWith).toBe(1000);
      },
    );
    expect(connected).toBe(0);
  });

  test("接続できたら知らせ、続けて届いた通知も後から届いた通知も処理してACKする", async () => {
    const controller = new AbortController();
    const events: string[] = [];
    await withFakeAutopush(
      (message, socket) => {
        const receive = (version: string): void =>
          socket.receive(JSON.parse(notificationText(version)) as object);
        if (message.messageType === "hello") {
          socket.receive(hello);
          receive("1");
        } else if (socket.sent.length === 2) {
          setTimeout(() => receive("2"), 0);
        } else {
          controller.abort();
        }
      },
      async (sockets) => {
        await listenAutopush(
          session,
          async (notification) => {
            events.push(notification.version);
            return 100;
          },
          controller.signal,
          () => {
            events.push("connected");
          },
        );

        expect(sockets[0]?.sent.map((message) => message.messageType)).toEqual([
          "hello",
          "ack",
          "ack",
        ]);
        expect(sockets[0]?.sent[0]).toMatchObject({ uaid: session.uaid });
      },
    );
    expect(events).toEqual(["connected", "1", "2"]);
  });

  test("受信を待っている間に切断されたら、閉じたコードと理由を例外で知らせる", async () => {
    await withFakeAutopush(
      (_message, socket) => socket.receive(hello),
      async (sockets) => {
        const error = await failureOf(
          listenAutopush(
            session,
            async () => 100,
            undefined,
            () => {
              setTimeout(() => sockets[0]?.disconnect(1001, "going away"), 0);
            },
          ),
        );

        expect(error).toMatchObject({ message: expect.stringContaining("1001 going away") });
      },
    );
  });

  test("受信を待っている間に停止を指示されたら、接続を閉じて終わる", async () => {
    const controller = new AbortController();
    await withFakeAutopush(
      (_message, socket) => socket.receive(hello),
      async (sockets) => {
        await listenAutopush(
          session,
          async () => 100,
          controller.signal,
          () => {
            setTimeout(() => controller.abort(), 0);
          },
        );

        expect(sockets[0]?.closedWith).toBe(1000);
      },
    );
  });

  test("登録は、サーバーが割り当てたUAIDとendpointを、送ったchannelIDと組にして返す", async () => {
    await withFakeAutopush(
      (message, socket) => socket.receive(registrationReply(message)),
      async (sockets) => {
        const registered = await registerAutopush();

        expect(registered).toEqual({
          uaid: "uaid-1",
          channelId: sockets[0]?.sent[1]?.channelID as string,
          endpoint: "https://push.example/1",
        });
        expect(sockets[0]?.closedWith).toBe(1000);
      },
    );
  });

  test("helloかregisterを断られるか、別のchannelIDを返されたら、登録を例外にする", async () => {
    for (const [refused, reason] of [
      [{ messageType: "hello", status: 503 }, "helloが失敗しました: 503"],
      [{ messageType: "register", status: 409 }, "registerが失敗しました: 409"],
      [{ messageType: "register", channelID: "other" }, "channelIDが一致しません"],
    ] as const) {
      await withFakeAutopush(
        (message, socket) => {
          const reply = registrationReply(message);
          socket.receive(
            message.messageType === refused.messageType ? { ...reply, ...refused } : reply,
          );
        },
        async (sockets) => {
          expect(await failureOf(registerAutopush())).toMatchObject({
            message: expect.stringContaining(reason),
          });
          expect(sockets[0]?.closedWith).toBe(1000);
        },
      );
    }
  });

  function registrationReply(message: Record<string, unknown>): object {
    if (message.messageType === "hello") return hello;
    return {
      messageType: "register",
      status: 200,
      channelID: message.channelID,
      pushEndpoint: "https://push.example/1",
    };
  }
});

/** `rejects` は終わらない Promise をテストの時間切れより長く待ち続けるので使わない。 */
async function failureOf(promise: Promise<unknown>): Promise<unknown> {
  return await promise.then(
    () => null,
    (error: unknown) => error,
  );
}

function notificationText(version: string): string {
  return JSON.stringify({
    messageType: "notification",
    channelID: "channel-1",
    version,
    data: "ciphertext",
    headers: { encoding: "aes128gcm" },
  });
}
