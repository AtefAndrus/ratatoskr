import { describe, expect, jest, spyOn, test } from "bun:test";

import * as autopush from "../src/autopush/client";
import { AuthFailureTracker } from "../src/services/authFailureTracker";
import { ensurePushSubscription } from "../src/services/pushSubscription";
import { ReceiverSupervisor } from "../src/services/receiverSupervisor";
import { clearRecentLogs, getRecentLogs } from "../src/utils/logger";
import { InternalGraphqlConfigurationProvider } from "../src/x/internalGraphqlConfiguration";
import { XPushRegistrationError } from "../src/x/pushRegistration";
import { addReceiver, createTestContext, type TestContext } from "./helpers/database";
import { useFakeTimers, useRealTimers, advanceTimers } from "./helpers/timers";

const LOGIN_URL = "https://x.com/i/api/1.1/notifications/settings/login.json";

function addSubscribedReceiver(context: TestContext): number {
  const id = addReceiver(context);
  context.receivers.savePushSubscription(
    context.receivers.getById(id)!,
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

/** AutoPush が発行する購読を、呼ぶたびに番号を増やして返す偽の関数へ差し替える。 */
function issueSubscriptions(beforeReturn?: () => void) {
  let issued = 0;
  return spyOn(autopush, "registerAutopush").mockImplementation(async () => {
    issued += 1;
    beforeReturn?.();
    return {
      uaid: `uaid-${issued}`,
      channelId: `channel-${issued}`,
      endpoint: `https://push.example/new-${issued}`,
    };
  });
}

/**
 * 監督を動かし、`listens` の順に AutoPush の受信を終わらせる。
 * 尽きた後の受信が始まるか、X への登録が失敗したら、停止を指示する。
 * どちらも起きない壊れ方や、停止に応じない壊れ方で差し替えを残すと、別のテストまで落ちる。
 * そのため、1 秒で停止を指示し、2 秒で待つのをやめる。
 * `registrationStatus` に配列を渡すと、登録の失敗では止めず、再試行を待てるように期限を延ばす。
 */
async function supervise(
  context: TestContext,
  listens: Error[],
  registrationStatus: number | number[] = 200,
  onRequest: (pushRegisteredAt: string | null | undefined) => void = () => undefined,
): Promise<{
  uaids: string[];
  outcomes: string[];
  registeredAt: string | null | undefined;
  /** 停止を指示した後に、X への要求が止まる指示を受け取っていたか。 */
  requestsStopped: boolean[];
}> {
  const controller = new AbortController();
  const supervisor = new ReceiverSupervisor({
    ...context,
    delivery: null,
    internalGraphqlConfiguration: new InternalGraphqlConfigurationProvider(() => {}),
    internalPollEnabled: false,
  });
  const uaids: string[] = [];
  const requestSignals: Array<AbortSignal | null | undefined> = [];
  let registeredAt: string | null | undefined;
  const spies = [
    issueSubscriptions(),
    spyOn(globalThis, "fetch").mockImplementation((async (_input: unknown, init: RequestInit) => {
      requestSignals.push(init.signal);
      onRequest(supervisor.statuses()[0]?.pushRegisteredAt);
      return new Response("{}", {
        status:
          typeof registrationStatus === "number"
            ? registrationStatus
            : (registrationStatus.shift() ?? 500),
      });
    }) as unknown as typeof fetch),
    spyOn(autopush, "listenAutopush").mockImplementation(async (session) => {
      uaids.push(session.uaid);
      const failure = listens.shift();
      if (failure !== undefined) throw failure;
      registeredAt = supervisor.statuses()[0]?.pushRegisteredAt;
      controller.abort();
    }),
  ];
  const recordOutcome = spyOn(AuthFailureTracker.prototype, "record").mockImplementation(
    (outcome) => {
      if (outcome !== "ok" && typeof registrationStatus === "number") controller.abort();
    },
  );
  const abandoned = Promise.withResolvers<never>();
  const deadlines = [
    setTimeout(() => controller.abort(), typeof registrationStatus === "number" ? 1000 : 301000),
    setTimeout(
      () => abandoned.reject(new Error("監督が停止しない")),
      typeof registrationStatus === "number" ? 2000 : 302000,
    ),
  ];
  try {
    await Promise.race([supervisor.run(controller.signal), abandoned.promise]);
    return {
      uaids,
      outcomes: recordOutcome.mock.calls.map(([outcome]) => outcome),
      registeredAt,
      requestsStopped: requestSignals.map((signal) => signal?.aborted ?? false),
    };
  } finally {
    for (const deadline of deadlines) clearTimeout(deadline);
    recordOutcome.mockRestore();
    for (const spy of spies) spy.mockRestore();
  }
}

describe("Web Push の購読の用意", () => {
  test("AutoPush の応答待ちに受信アカウントが入れ替わったら購読を保存せず X を呼ばない", async () => {
    const context = createTestContext();
    const id = addReceiver(context);
    const spy = issueSubscriptions(() => {
      context.receivers.remove("receiver-a");
      expect(addReceiver(context, "receiver-b")).toBe(id);
    });
    try {
      const respond = jest.fn(async () => new Response("{}"));
      const error = await register(context, id, respond).catch((cause: unknown) => cause);
      expect(context.receivers.getById(id)?.push).toBeNull();
      expect(respond).not.toHaveBeenCalled();
      expect(error).toBeInstanceOf(Error);
      expect(error).toMatchObject({ message: "受信アカウントが削除されたか、入れ替わりました" });
    } finally {
      spy.mockRestore();
      context.db.close();
    }
  });

  test("X の応答待ちに同じラベルで受信アカウントを作り直しても登録時刻を引き継がない", async () => {
    const context = createTestContext();
    try {
      const id = addSubscribedReceiver(context);
      const error = await register(context, id, async () => {
        context.receivers.remove("receiver-a");
        expect(addReceiver(context)).toBe(id);
        context.db.run("UPDATE receivers SET created_at = '2000-01-01T00:00:00.000Z'");
        return new Response("{}");
      }).catch((cause: unknown) => cause);
      expect(context.receivers.listSummaries()[0]?.pushRegisteredAt).toBeNull();
      expect(error).toBeInstanceOf(Error);
      expect(error).toMatchObject({ message: "受信アカウントが削除されたか、入れ替わりました" });
    } finally {
      context.db.close();
    }
  });

  test("受信アカウントが入れ替わった後に X が登録を拒否したら元のエラーを返す", async () => {
    const context = createTestContext();
    try {
      const id = addSubscribedReceiver(context);
      const failure = register(context, id, async () => {
        context.receivers.remove("receiver-a");
        expect(addReceiver(context, "receiver-b")).toBe(id);
        return new Response("denied", { status: 403 });
      });
      await expect(failure).rejects.toBeInstanceOf(XPushRegistrationError);
    } finally {
      context.db.close();
    }
  });

  test("購読と登録の応答待ちに認証情報を更新しても購読と登録時刻を保存する", async () => {
    const context = createTestContext();
    const spy = issueSubscriptions(() => {
      context.receivers.updateCredentials("receiver-a", { authToken: "auth", csrfToken: "next" });
    });
    try {
      const id = addReceiver(context);
      await register(context, id, async () => {
        context.receivers.updateCredentials("receiver-a", { authToken: "auth", csrfToken: "last" });
        return new Response("{}");
      });
      expect(context.receivers.getById(id)).toMatchObject({
        credentials: { csrfToken: "last" },
        push: { registeredAt: expect.any(String) },
      });
    } finally {
      spy.mockRestore();
      context.db.close();
    }
  });

  test("X への登録が通ったら時刻とやり取りを保存し、次からは X を呼ばない", async () => {
    const context = createTestContext();
    try {
      const id = addSubscribedReceiver(context);
      clearRecentLogs();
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
      expect(getRecentLogs({ level: "info" })).toEqual([
        expect.stringContaining(
          'Web Push subscription registered with X {"receiver":"receiver-a"}',
        ),
      ]);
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

  test("X が成功を返しても保存に失敗したら、その失敗を残して未登録のままにする", async () => {
    const context = createTestContext();
    try {
      const id = addSubscribedReceiver(context);
      const record = context.exchanges.record.bind(context.exchanges);
      spyOn(context.exchanges, "record")
        .mockImplementation(record)
        .mockImplementationOnce(() => {
          throw new Error("disk full");
        });

      await expect(register(context, id, async () => new Response("{}"))).rejects.toThrow(
        "disk full",
      );
      expect(context.exchanges.listRecent(10)).toMatchObject([
        { source: "x_push_registration", responseStatus: null, error: "disk full" },
      ]);
      expect(context.receivers.getById(id)?.push?.registeredAt).toBeNull();
    } finally {
      context.db.close();
    }
  });

  test("登録した時刻の保存に失敗しても、その失敗を残して未登録のままにする", async () => {
    const context = createTestContext();
    try {
      const id = addSubscribedReceiver(context);
      spyOn(context.receivers, "markPushRegistered").mockImplementation(() => {
        throw new Error("disk full");
      });

      await expect(register(context, id, async () => new Response("{}"))).rejects.toThrow(
        "disk full",
      );
      expect(context.exchanges.listRecent(10)).toMatchObject([
        { source: "x_push_registration", responseStatus: null, error: "disk full" },
        { source: "x_push_registration", responseStatus: 200, error: null },
      ]);
      expect(context.receivers.getById(id)?.push?.registeredAt).toBeNull();
    } finally {
      context.db.close();
    }
  });

  test("購読が無いときと取り直しを頼まれたときは、AutoPush から購読を取って X へ登録する", async () => {
    const context = createTestContext();
    const registerAutopush = issueSubscriptions();
    try {
      const id = addReceiver(context);
      clearRecentLogs();
      const sent: unknown[] = [];
      const respond = async (init: RequestInit) => {
        const { push_device_info: info } = JSON.parse(String(init.body)) as {
          push_device_info: Record<string, unknown>;
        };
        sent.push([info.token, info.encryption_key1, info.encryption_key2]);
        return new Response("{}");
      };

      const first = await register(context, id, respond);
      await register(context, id, respond);
      const renewed = await register(context, id, respond, { renew: true });

      const [firstPush, renewedPush] = [first.receiver.push!, renewed.receiver.push!];
      expect(sent).toEqual([
        ["https://push.example/new-1", firstPush.keys.publicKey, firstPush.keys.authSecret],
        ["https://push.example/new-2", renewedPush.keys.publicKey, renewedPush.keys.authSecret],
      ]);
      expect(firstPush.keys.publicKey).not.toBe("");
      expect(renewedPush.keys.publicKey).not.toBe(firstPush.keys.publicKey);
      expect(firstPush.session).toMatchObject({ uaid: "uaid-1", channelId: "channel-1" });
      expect(renewedPush.session).toMatchObject({ uaid: "uaid-2", channelId: "channel-2" });
      expect(renewedPush.registeredAt).toEqual(expect.any(String));
      expect([first.authVerified, renewed.authVerified]).toEqual([true, true]);
      expect(registerAutopush).toHaveBeenCalledTimes(2);
      expect(context.receivers.getById(id)).toEqual(renewed.receiver);
      expect(
        getRecentLogs({ level: "info" }).filter((line) =>
          line.includes("AutoPush subscription created"),
        ),
      ).toHaveLength(2);
    } finally {
      registerAutopush.mockRestore();
      context.db.close();
    }
  });
});

describe("ReceiverSupervisor が用意する購読", () => {
  test("起動時は保存済みの購読を使い、X へ登録したときだけ認証の成功に数える", async () => {
    const context = createTestContext();
    try {
      const id = addSubscribedReceiver(context);

      const registering = await supervise(context, []);
      const registeredAt = context.receivers.getById(id)?.push?.registeredAt;
      expect(registering).toEqual({
        uaids: ["uaid"],
        outcomes: ["ok"],
        registeredAt,
        requestsStopped: [true],
      });
      expect(registeredAt).toEqual(expect.any(String));

      expect(await supervise(context, [])).toEqual({
        uaids: ["uaid"],
        outcomes: [],
        registeredAt,
        requestsStopped: [],
      });
    } finally {
      context.db.close();
    }
  });

  test("購読を取り直して X への登録に失敗したら同じ購読で再試行する", async () => {
    const context = createTestContext();
    useFakeTimers();
    try {
      const id = addSubscribedReceiver(context);
      context.receivers.markPushRegistered(
        context.receivers.getById(id)!,
        "2026-01-01T00:00:00.000Z",
      );
      const statusesAtRequest: Array<string | null | undefined> = [];
      const running = supervise(
        context,
        [new autopush.AutopushUaidChangedError("other")],
        [500, 200],
        (pushRegisteredAt) => statusesAtRequest.push(pushRegisteredAt),
      );
      await advanceTimers(303000);
      const result = await running;
      expect(result.requestsStopped).toHaveLength(2);
      expect(statusesAtRequest).toEqual(["2026-01-01T00:00:00.000Z", null]);
      expect(result.uaids).toEqual(["uaid", "uaid-1"]);
      expect(result.registeredAt).toEqual(context.receivers.getById(id)?.push?.registeredAt);
    } finally {
      useRealTimers();
      context.db.close();
    }
  });

  test("AutoPush の UAID が変わったら、購読を取り直してからつなぎ直す", async () => {
    const context = createTestContext();
    try {
      const id = addSubscribedReceiver(context);
      context.receivers.markPushRegistered(
        context.receivers.getById(id)!,
        "2026-01-01T00:00:00.000Z",
      );

      const result = await supervise(context, [new autopush.AutopushUaidChangedError("other")]);

      expect(result.uaids).toEqual(["uaid", "uaid-1"]);
      expect(result.outcomes).toEqual(["ok"]);
      expect(Date.parse(result.registeredAt ?? "")).toBeGreaterThan(Date.parse("2026-01-01"));
      expect(result.requestsStopped).toEqual([true]);
      expect(context.receivers.getById(id)?.push?.session.uaid).toBe("uaid-1");
    } finally {
      context.db.close();
    }
  });

  test("起動時と取り直しのどちらでも、X が登録を拒んだ理由が認証のときだけ、認証の失敗に数える", async () => {
    const cases = [
      { registeredAt: null, listens: [], uaids: [] },
      {
        registeredAt: "2026-01-01T00:00:00.000Z",
        listens: [new autopush.AutopushUaidChangedError("other")],
        uaids: ["uaid"],
      },
    ];
    const responses = [
      { status: 403, outcome: "failed" },
      { status: 500, outcome: "unknown" },
    ];
    for (const [{ registeredAt, listens, uaids }, { status, outcome }] of cases.flatMap((item) =>
      responses.map((response) => [item, response] as const),
    )) {
      const context = createTestContext();
      try {
        const id = addSubscribedReceiver(context);
        if (registeredAt !== null)
          context.receivers.markPushRegistered(context.receivers.getById(id)!, registeredAt);

        expect(await supervise(context, [...listens], status)).toMatchObject({
          uaids,
          outcomes: [outcome],
        });
      } finally {
        context.db.close();
      }
    }
  });
});
