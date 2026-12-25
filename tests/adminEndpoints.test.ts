import { describe, expect, test } from "bun:test";

import { z } from "zod";

import type { TimePage } from "../src/db/repositories/recentPage";
import { canonicalizeQuery } from "../src/http/adminAuth";
import { createAdminRouter } from "../src/http/adminEndpoints";
import {
  adminReadRequestSchema,
  executeAdminRead,
  type AdminReadRepositories,
  type AdminReadRequest,
} from "../src/http/adminReads";
import { hmacSha256Hex } from "../src/http/hmac";
import { clearRecentLogs, logger } from "../src/utils/logger";
import { generateClientTransactionId } from "../src/x/clientTransactionId";
import {
  addReceiver,
  addTarget,
  createTestContext,
  enqueueDelivery,
  postIdAt,
  queryPlan,
  recentPostId,
  recordSql,
} from "./helpers/database";

const SECRET = "test-admin-secret";

function inProcessReader(repositories: AdminReadRepositories) {
  return async (request: AdminReadRequest) => ({
    ...executeAdminRead(repositories, adminReadRequestSchema.parse(request)),
    headers: { "Content-Type": "application/json" },
  });
}

async function signedRequest(url: string, method = "GET", secret = SECRET): Promise<Request> {
  const parsed = new URL(url);
  const timestamp = Date.now();
  const message = `${method}\n${parsed.pathname}\n${canonicalizeQuery(parsed.searchParams)}\n${timestamp}`;
  const signature = await hmacSha256Hex(secret, message);
  return new Request(url, {
    method,
    headers: { "X-Admin-Timestamp": String(timestamp), "X-Admin-Signature": `sha256=${signature}` },
  });
}

/** /admin/logs の応答から、時刻と重さを除いた本文を行ごとに返す。 */
async function readLogs(query: string): Promise<string[]> {
  const router = createAdminRouter({
    adminApiSecret: SECRET,
    read: async () => ({ status: 200, body: "{}", headers: {} }),
    receiverStatuses: () => [],
  });
  const response = await router(await signedRequest(`http://localhost:3000/admin/logs?${query}`));
  expect(response.status).toBe(200);
  return [...(await response.text()).matchAll(/^\[.*?\] \[.*?\] (.*)$/gm)].map(
    (match) => match[1]!,
  );
}

const AUDIT_LISTS = [
  {
    op: "observations",
    time: "fetchedAt",
    index: "internal_graphql_observations_fetched_idx",
    filter: { target: "example", errors: "1" },
    bindings: { targetHandle: null },
  },
  {
    op: "deliveries",
    time: "attemptedAt",
    index: "discord_deliveries_attempted_idx",
    filter: { status: "failed" },
    bindings: { status: null },
  },
  {
    op: "exchanges",
    time: "occurredAt",
    index: "external_exchanges_occurred_idx",
    filter: { source: "x_push_registration" },
    bindings: { source: null },
  },
  {
    op: "notifications",
    time: "receivedAt",
    index: "autopush_frames_received_idx",
    filter: { kind: "post" },
    bindings: { kind: null },
  },
] as const;

const TIE_TIME = "2026-09-03T00:00:02.000Z";
const VERIFICATION = Buffer.from("sample verification").toString("base64");

async function seedAuditLists(context: ReturnType<typeof createTestContext>): Promise<void> {
  const receiverId = addReceiver(context);
  const targetId = addTarget(context);
  const otherTargetId = addTarget(context, { handle: "other" });
  const routeId = context.routes.add({ targetId, guildId: "g", channelId: "c" }).route.id;
  const transactionId = await generateClientTransactionId("GET", "/test", {
    verification: VERIFICATION,
    animationKey: "sample animation",
  });
  const times = [
    "2026-09-03T00:00:01.000Z",
    "2026-09-03T00:00:03.000Z",
    TIE_TIME,
    TIE_TIME,
    "2026-09-03T00:00:00.000Z",
    TIE_TIME,
  ];
  context.db.transaction(() => {
    for (const [offset, time] of times.entries()) {
      const id = offset + 1;
      const matching = id !== 4 && id !== 5;
      context.db
        .query(
          `INSERT INTO internal_graphql_observations
             (receiver_id, target_id, fetched_at, completed_at, query_id, endpoint,
              variables_json, features_json, response_status, transaction_id)
           VALUES ($receiverId, $targetId, $time, $time, 'q', 'e', '{}', '{}', $status, $transactionId)`,
        )
        .run({
          receiverId,
          targetId: id === 5 ? otherTargetId : targetId,
          time,
          status: id === 4 ? 200 : 404,
          transactionId: id === 2 ? transactionId : id === 6 ? "invalid" : null,
        });
      context.db
        .query(
          `INSERT INTO discord_deliveries
             (source, source_record_id, route_id, attempted_at, status)
           VALUES ('internal_graphql', $id, $routeId, $time, $status)`,
        )
        .run({ id, routeId, time, status: matching ? "failed" : "sent" });
      context.db
        .query(
          `INSERT INTO external_exchanges (source, occurred_at, method, url)
           VALUES ($source, $time, 'GET', 'https://example.test')`,
        )
        .run({ source: matching ? "x_push_registration" : "x_transaction_pairs", time });
      const frameId = id === 4 ? 3 : id;
      if (id !== 4)
        context.db
          .query("INSERT INTO autopush_frames (id, receiver_id, received_at) VALUES (?, ?, ?)")
          .run(frameId, receiverId, time);
      context.db
        .query(
          `INSERT INTO parsed_notifications (frame_id, parsed_at, parser_version, notification_kind)
           VALUES (?, ?, ?, ?)`,
        )
        .run(frameId, time, String(id), matching ? "post" : "other");
    }
  })();
}

describe("admin endpoints", () => {
  test.each(AUDIT_LISTS)("$op は時刻と id の順に全ページを重複なく返す", async (spec) => {
    const context = createTestContext();
    try {
      await seedAuditLists(context);
      const router = createAdminRouter({
        adminApiSecret: SECRET,
        read: inProcessReader(context),
        receiverStatuses: () => [],
      });
      const endpoint = `http://localhost:3000/admin/${spec.op}`;
      const schema = z.object({
        [spec.op]: z
          .object({
            id: z.number(),
            [spec.time]: z.string(),
            transactionVerification: z.string().nullable().optional(),
          })
          .array(),
      });
      const list = async (query: URLSearchParams) => {
        const result = await router(await signedRequest(`${endpoint}?${query}`));
        expect(result.status).toBe(200);
        const body: unknown = await result.json();
        if (spec.op === "observations") expect(JSON.stringify(body)).not.toContain("transactionId");
        return schema.parse(body)[spec.op]!;
      };
      expect(
        (await list(new URLSearchParams({ until: "2026-09-03T09:00:02+09:00" }))).map(
          ({ id }) => id,
        ),
      ).toEqual([1, 5]);

      for (const filtered of [false, true]) {
        const query = new URLSearchParams(filtered ? spec.filter : {});
        query.set("limit", "1");
        const rows: Awaited<ReturnType<typeof list>> = [];
        for (let i = 0; i < 7; i += 1) {
          const page = await list(query);
          if (page.length === 0) break;
          const last = page[0]!;
          rows.push(last);
          query.set("until", String(last[spec.time]));
          query.set("before", String(last.id));
        }
        expect(rows.map(({ id }) => id)).toEqual(filtered ? [2, 6, 3, 1] : [2, 6, 4, 3, 1, 5]);
        if (spec.op === "observations") {
          expect(rows[0]!.transactionVerification).toBe(VERIFICATION.slice(0, 16));
          expect(rows[1]!.transactionVerification).toBeNull();
          expect(rows[2]!.transactionVerification).toBeNull();
        }
      }
    } finally {
      context.db.close();
    }
  });

  test.each(AUDIT_LISTS)("$op は時刻の索引で先頭と続きのページを読む", (spec) => {
    const context = createTestContext();
    try {
      const pages: Array<TimePage | undefined> = [
        undefined,
        { until: TIE_TIME },
        { until: TIE_TIME, before: 10 },
      ];
      for (const page of pages) {
        const limit = 10;
        const issued = recordSql(context.db, () =>
          executeAdminRead(context, { op: spec.op, limit, errorsOnly: false, page }),
        );
        const details = queryPlan(context.db, issued.at(-1)!, {
          limit,
          ...spec.bindings,
          ...page,
        });
        expect(details.some((detail) => /^SCAN \S+$/.test(detail))).toBe(false);
        expect(details.filter((detail) => detail.includes(spec.index))).toHaveLength(
          page?.before === undefined ? 1 : 2,
        );
        if (page !== undefined) {
          expect(
            details.some((detail) => detail.startsWith("SEARCH ") && detail.includes(spec.index)),
          ).toBe(true);
        }
      }
    } finally {
      context.db.close();
    }
  });

  test.each(AUDIT_LISTS)("$op は無効な limit、until、before を 400 にする", async ({ op }) => {
    const router = createAdminRouter({
      adminApiSecret: SECRET,
      read: () => {
        throw new Error("Invalid queries must not reach the database");
      },
      receiverStatuses: () => [],
    });
    const check = async (query: string, error: string) => {
      const result = await router(
        await signedRequest(`http://localhost:3000/admin/${op}?${query}`),
      );
      expect(result.status).toBe(400);
      expect(await result.json()).toEqual({ error });
    };
    for (const raw of ["", "0", "1.5", "1001", "invalid"]) {
      await check(`limit=${raw}&until=invalid`, "Invalid limit");
    }
    await check("until=invalid", "Invalid until");
    await check("before=1", "before requires until");
    for (const raw of ["", "1.5", "-1", "9007199254740992", "invalid"]) {
      await check(`until=${TIE_TIME}&before=${raw}`, "Invalid before");
    }
  });

  test("deliveries の status と logs の level は、決まった値だけを受け付ける", async () => {
    const requests: AdminReadRequest[] = [];
    const router = createAdminRouter({
      adminApiSecret: SECRET,
      read: async (request) => {
        requests.push(request);
        return { status: 200, body: "{}", headers: {} };
      },
      receiverStatuses: () => [],
    });
    const get = async (query: string) =>
      await router(await signedRequest(`http://localhost:3000/admin/${query}`));
    for (const status of ["sent", "failed", "skipped_duplicate"] as const) {
      expect((await get(`deliveries?limit=1000&status=${status}`)).status).toBe(200);
      expect(requests.at(-1)).toEqual({
        op: "deliveries",
        limit: 1_000,
        status,
      });
    }
    for (const level of ["debug", "info", "warn", "error"]) {
      expect((await get(`logs?level=${level}`)).status).toBe(200);
    }
    for (const raw of ["", "SENT", "bogus"]) {
      const status = await get(`deliveries?status=${raw}`);
      expect(status.status).toBe(400);
      expect(await status.json()).toEqual({ error: "Invalid status" });
      const level = await get(`logs?level=${raw}`);
      expect(level.status).toBe(400);
      expect(await level.json()).toEqual({ error: "Invalid level" });
    }
    expect(requests).toHaveLength(3);
  });

  test("logs の level は、その重さ以上のログを残す", async () => {
    clearRecentLogs();
    logger.info("info line");
    logger.warn("warn line");
    logger.error("error line");

    expect(await readLogs("level=warn")).toEqual(["warn line", "error line"]);
    expect(await readLogs("level=error")).toEqual(["error line"]);
  });

  test("logs の lines は、新しい側からその行数だけを返す", async () => {
    clearRecentLogs();
    for (const line of ["first", "second", "third"]) logger.info(line);

    expect(await readLogs("lines=2")).toEqual(["second", "third"]);
  });

  test("logs の since は、その時刻より前のログを除く", async () => {
    clearRecentLogs();
    logger.info("line");

    expect(await readLogs("since=2000-01-01T00:00:00Z")).toEqual(["line"]);
    expect(await readLogs("since=2999-01-01T00:00:00Z")).toEqual([]);
  });

  test("logs の lines と since は、範囲の外と読めない値を 400 にする", async () => {
    const router = createAdminRouter({
      adminApiSecret: SECRET,
      read: async () => ({ status: 200, body: "{}", headers: {} }),
      receiverStatuses: () => [],
    });
    for (const [query, error] of [
      ["lines=0", "Invalid lines"],
      ["lines=5001", "Invalid lines"],
      ["lines=1.5", "Invalid lines"],
      ["lines=invalid", "Invalid lines"],
      ["since=invalid", "Invalid since"],
    ] as const) {
      const response = await router(
        await signedRequest(`http://localhost:3000/admin/logs?${query}`),
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error });
    }
    expect(
      (await router(await signedRequest("http://localhost:3000/admin/logs?lines=5000"))).status,
    ).toBe(200);
  });

  test("posts は limit を読み取りへ渡し、無効な limit を 400 にする", async () => {
    const requests: AdminReadRequest[] = [];
    const router = createAdminRouter({
      adminApiSecret: SECRET,
      read: async (request) => {
        requests.push(request);
        return { status: 200, body: "{}", headers: {} };
      },
      receiverStatuses: () => [],
    });
    const get = async (query: string) =>
      await router(await signedRequest(`http://localhost:3000/admin/posts/1?${query}`));

    expect((await get("limit=7")).status).toBe(200);
    expect(requests).toEqual([{ op: "posts", postId: "1", limit: 7 }]);
    expect((await get("limit=0")).status).toBe(400);
    expect(requests).toHaveLength(1);
  });

  test("until の時差の + をクエリにそのまま書くと空白に復号されるが、+ に戻して同じ時刻として読む", async () => {
    const requests: AdminReadRequest[] = [];
    const router = createAdminRouter({
      adminApiSecret: SECRET,
      read: (request) => {
        requests.push(request);
        return Promise.resolve({ status: 200, headers: {}, body: "{}" });
      },
      receiverStatuses: () => [],
    });
    for (const until of ["2026-09-03T09:00:02+09:00", "2026-09-03T09:00:02.000+09:00"]) {
      const result = await router(
        await signedRequest(`http://localhost:3000/admin/observations?until=${until}`),
      );
      expect(result.status).toBe(200);
    }
    expect(
      requests.map((request) => (request.op === "observations" ? request.page?.until : null)),
    ).toEqual([TIE_TIME, TIE_TIME]);
  });

  test("runs は起動記録を返し、before で続きが読める", async () => {
    const context = createTestContext();
    try {
      const now = new Date(TIE_TIME);
      const first = context.processRuns.start("1.0.0", now);
      const second = context.processRuns.start("1.1.0", now);
      const router = createAdminRouter({
        adminApiSecret: SECRET,
        read: inProcessReader(context),
        receiverStatuses: () => [],
      });
      const list = async (query: string) => {
        const response = await router(
          await signedRequest(`http://localhost:3000/admin/runs?${query}`),
        );
        return { status: response.status, body: (await response.json()) as unknown };
      };
      expect(await list("limit=1")).toMatchObject({
        status: 200,
        body: { runs: [{ id: second }] },
      });
      expect(await list(`limit=1&before=${second}`)).toMatchObject({
        status: 200,
        body: { runs: [{ id: first }] },
      });
      expect(await list("before=0")).toEqual({ status: 200, body: { runs: [] } });
      expect(await list("before=-1")).toEqual({ status: 400, body: { error: "Invalid before" } });
      expect(await list("limit=1001")).toEqual({ status: 400, body: { error: "Invalid limit" } });
    } finally {
      context.db.close();
    }
  });

  test.each([500, 503, 504])(
    "DB 読み取りのエラー %s を全エンドポイントでそのまま返す",
    async (status) => {
      const body = ' { "error": "reader failed" }\n';
      const router = createAdminRouter({
        adminApiSecret: SECRET,
        read: async () => ({
          status,
          body: new TextEncoder().encode(body),
          headers: { "Content-Type": "application/json", "Retry-After": "5" },
        }),
        receiverStatuses: () => {
          throw new Error("Failed DB reads must not request runtime status");
        },
      });
      for (const path of [
        "metrics",
        "backlog",
        "receivers",
        "targets",
        "notifications",
        "deliveries",
        "observations",
        "observations/1",
        "posts/1",
        "exchanges",
        "runs",
      ]) {
        const response = await router(await signedRequest(`http://localhost:3000/admin/${path}`));
        expect(response.status).toBe(status);
        expect(response.headers.get("Retry-After")).toBe("5");
        expect(await response.text()).toBe(body);
      }
    },
  );

  test("DB の JSON 本文を再整形せずに返す", async () => {
    const body = ' { "targets": ["日本語"], "routes": [] }\n';
    const router = createAdminRouter({
      adminApiSecret: SECRET,
      read: async () => ({ status: 200, body: new TextEncoder().encode(body), headers: {} }),
      receiverStatuses: () => [],
    });
    const response = await router(await signedRequest("http://localhost:3000/admin/targets"));
    expect(await response.text()).toBe(body);
  });

  test.each(["/admin/metrics", "/admin/receivers"])(
    "%s は子プロセスの本文が JSON として読めなければ JSON の 500 を返す",
    async (path) => {
      const router = createAdminRouter({
        adminApiSecret: SECRET,
        read: async () => ({
          status: 200,
          body: new TextEncoder().encode("not json"),
          headers: {},
        }),
        receiverStatuses: () => [],
      });
      const response = await router(await signedRequest(`http://localhost:3000${path}`));
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "Invalid admin database reader response" });
    },
  );

  test("認証と読み取り専用の制約を守る", async () => {
    const context = createTestContext();
    try {
      addReceiver(context);
      const target = addTarget(context, { handle: "example" });
      const route = context.routes.add({ targetId: target, guildId: "g", channelId: "c" }).route;
      context.backlog.ensure(target);
      context.backlog.startFromLatest(target, "cursor-1", "2026-09-03T00:00:00.000Z");
      enqueueDelivery(context, {
        targetId: target,
        routeId: route.id,
        postId: "1",
        postUrl: "https://x.com/example/status/1",
        kindsJson: '["posts"]',
        postCreatedAt: "2026-09-03T00:00:00.000Z",
        source: "internal_graphql",
        sourceRecordId: 1,
        queuedAt: "2026-09-03T00:00:00.000Z",
      });
      for (const postId of ["2", "3"]) {
        enqueueDelivery(context, {
          targetId: target,
          routeId: route.id,
          postId,
          postUrl: `https://x.com/example/status/${postId}`,
          kindsJson: '["posts"]',
          postCreatedAt: "2026-09-03T00:00:00.000Z",
          source: "internal_graphql",
          sourceRecordId: Number(postId),
          queuedAt: "2026-09-03T00:00:00.000Z",
        });
      }
      context.db.query("UPDATE delivery_queue SET state = 'sending' WHERE post_id = '2'").run();
      context.db.query("UPDATE delivery_queue SET state = 'failed' WHERE post_id = '3'").run();
      const router = createAdminRouter({
        adminApiSecret: SECRET,
        read: inProcessReader(context),
        receiverStatuses: () => [],
      });
      const base = "http://localhost:3000";

      expect((await router(await signedRequest(`${base}/admin/metrics`, "POST"))).status).toBe(405);
      expect((await router(new Request(`${base}/admin/metrics`))).status).toBe(401);
      expect(
        (await router(await signedRequest(`${base}/admin/metrics`, "GET", "wrong"))).status,
      ).toBe(401);
      expect((await router(await signedRequest(`${base}/admin/unknown`))).status).toBe(404);

      const metrics = await router(await signedRequest(`${base}/admin/metrics`));
      expect(metrics.status).toBe(200);
      expect(await metrics.json()).toMatchObject({
        tables: { receivers: 1, routes: 1 },
        receivers: [],
      });

      const targets = await router(await signedRequest(`${base}/admin/targets`));
      expect(await targets.json()).toMatchObject({
        routes: [{ handle: "example", channelId: "c" }],
      });

      const backlog = await router(await signedRequest(`${base}/admin/backlog`));
      expect(await backlog.json()).toMatchObject({
        queue: { pending: 1, sending: 1, failed: 1 },
        progress: [
          { targetHandle: "example", nextCursor: "cursor-1", lastStopReason: "page_saved" },
        ],
      });

      const receivers = await router(await signedRequest(`${base}/admin/receivers`));
      const receiversBody = await receivers.text();
      expect(JSON.parse(receiversBody)).toMatchObject({ receivers: [{ label: "receiver-a" }] });
      expect(receiversBody).not.toContain("csrf");

      expect((await router(await signedRequest(`${base}/admin/observations?limit=0`))).status).toBe(
        400,
      );
      expect((await router(await signedRequest(`${base}/admin/observations/999`))).status).toBe(
        404,
      );
      expect((await router(await signedRequest(`${base}/admin/observations/abc`))).status).toBe(
        400,
      );
      expect(
        (await router(await signedRequest(`${base}/admin/deliveries?status=bogus`))).status,
      ).toBe(400);

      clearRecentLogs();
      logger.warn("first warning", { value: 1 });
      logger.info("plain info");
      const logs = await router(await signedRequest(`${base}/admin/logs?level=warn&lines=10`));
      const body = await logs.text();
      expect(body).toContain("first warning");
      expect(body).not.toContain("plain info");
    } finally {
      context.db.close();
    }
  });

  test("投稿 ID から通知、観測、投稿先ごとのキュー状態をまとめて返す", async () => {
    const context = createTestContext();
    try {
      const receiver = addReceiver(context);
      const target = addTarget(context, { handle: "example" });
      const other = addTarget(context, { handle: "other" });
      const route = context.routes.add({ targetId: target, guildId: "g", channelId: "c1" }).route;
      const filtered = context.routes.add({
        targetId: target,
        guildId: "g",
        channelId: "c2",
        kinds: { reposts: false },
      }).route;
      context.routes.add({ targetId: other, guildId: "g", channelId: "c3" });
      const originalId = recentPostId(-60_000);
      const postedAtMs = Date.now();
      const repostId = postIdAt(new Date(postedAtMs).toISOString());
      const frameId = context.notifications.insertFrame({
        receiverId: receiver,
        receivedAt: "2026-10-17T00:00:00.000Z",
        rawText: "{}",
        messageType: null,
        channelId: null,
        version: null,
        encryptedData: null,
        headersJson: null,
      });
      const notificationId = context.notifications.insertParsed({
        frameId,
        parsedAt: "2026-10-17T00:00:00.000Z",
        parserVersion: "test",
        decryptedText: null,
        payloadJson: null,
        notificationKind: "post",
        postId: originalId,
        postUrl: `https://x.com/author/status/${originalId}`,
        authorHandle: "author",
        notificationPostId: repostId,
        notificationTitle: null,
        targetId: target,
        parseError: null,
      });
      const observation = {
        receiverId: receiver,
        targetId: target,
        completedAt: "2026-10-17T00:00:01.000Z",
        queryId: "q",
        endpoint: "UserTweets",
        variablesJson: "{}",
        featuresJson: "{}",
        transactionId: null,
        responseStatus: 200,
        responseText: null,
        rateLimitLimit: null,
        rateLimitRemaining: null,
        rateLimitResetAt: null,
        error: null,
        parseError: null,
      };
      const post = {
        postId: repostId,
        createdAt: null,
        authorUserId: null,
        authorHandle: "example",
        typesJson: '["repost"]',
        referencedPostIdsJson: JSON.stringify([originalId]),
        referencedAuthorHandle: "author",
        mediaTypesJson: null,
        rawResultJson: "{}",
        isTargetAuthor: 1,
      };
      for (const fetchedAt of ["2026-10-17T00:00:01.000Z", "2026-10-17T00:01:01.000Z"]) {
        context.observations.recordObservation({ ...observation, fetchedAt }, [post]);
      }
      enqueueDelivery(context, {
        targetId: target,
        routeId: route.id,
        postId: repostId,
        postUrl: `https://x.com/author/status/${originalId}`,
        kindsJson: '["reposts"]',
        postCreatedAt: "2026-10-17T00:00:00.000Z",
        source: "webpush",
        sourceRecordId: notificationId,
        queuedAt: "2026-10-17T00:00:00.000Z",
      });
      const router = createAdminRouter({
        adminApiSecret: SECRET,
        read: inProcessReader(context),
        receiverStatuses: () => [],
      });
      const base = "http://localhost:3000";

      expect((await router(await signedRequest(`${base}/admin/posts/abc`))).status).toBe(400);
      const response = await router(
        await signedRequest(`${base}/admin/posts/${originalId}?limit=1`),
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        postIds: Array<{ postId: string; postedAt: string }>;
        notifications: unknown[];
        observations: { count: number; lastFetchedAt: string; sightings: unknown[] };
        routes: Array<{ channelId: string; queue: unknown[] }>;
      };
      expect(body.postIds.map((entry) => entry.postId)).toEqual([originalId, repostId]);
      expect(body.postIds[1]?.postedAt).toBe(new Date(postedAtMs).toISOString());
      expect(body.notifications).toHaveLength(1);
      expect(body.observations).toMatchObject({
        count: 2,
        lastFetchedAt: "2026-10-17T00:01:01.000Z",
        sightings: [{ postId: repostId, receiverLabel: "receiver-a", isNew: 1 }],
      });
      expect(body.routes.map((r) => r.channelId)).toEqual(["c1", "c2", "c3"]);
      expect(body.routes[0]?.queue).toMatchObject([{ state: "pending", source: "webpush" }]);
      expect(body.routes[1]).toMatchObject({
        id: filtered.id,
        kinds: { reposts: false },
        queue: [],
      });

      const unknown = await router(await signedRequest(`${base}/admin/posts/1`));
      expect(await unknown.json()).toMatchObject({
        postIds: [{ postId: "1" }],
        notifications: [],
        observations: { count: 0, lastFetchedAt: null, sightings: [] },
        routes: [{ queue: [] }, { queue: [] }, { queue: [] }],
      });

      const outOfRange = await router(
        await signedRequest(`${base}/admin/posts/37000000000000000000000`),
      );
      expect(outOfRange.status).toBe(200);
      expect(await outOfRange.json()).toMatchObject({ postIds: [{ postedAt: null }] });
    } finally {
      context.db.close();
    }
  });

  test("通知の無いリポストと他の対象のタイムラインに出た投稿も投稿先と送信履歴までたどる", async () => {
    const context = createTestContext();
    try {
      const receiver = addReceiver(context);
      const target = addTarget(context, { handle: "example" });
      const author = addTarget(context, { handle: "Author" });
      const route = context.routes.add({ targetId: target, guildId: "g", channelId: "c1" }).route;
      context.routes.add({ targetId: author, guildId: "g", channelId: "c2" });
      const originalId = recentPostId(-60_000);
      const repostId = recentPostId();
      const recorded = context.observations.recordObservation(
        {
          receiverId: receiver,
          targetId: target,
          fetchedAt: "2026-10-17T00:00:01.000Z",
          completedAt: "2026-10-17T00:00:01.000Z",
          queryId: "q",
          endpoint: "UserTweets",
          variablesJson: "{}",
          featuresJson: "{}",
          transactionId: null,
          responseStatus: 200,
          responseText: null,
          rateLimitLimit: null,
          rateLimitRemaining: null,
          rateLimitResetAt: null,
          error: null,
          parseError: null,
        },
        [
          {
            postId: repostId,
            createdAt: null,
            authorUserId: null,
            authorHandle: "example",
            typesJson: '["repost"]',
            referencedPostIdsJson: JSON.stringify([originalId]),
            referencedAuthorHandle: "author",
            mediaTypesJson: null,
            rawResultJson: "{}",
            isTargetAuthor: 1,
          },
          {
            postId: originalId,
            createdAt: null,
            authorUserId: null,
            authorHandle: "author",
            typesJson: '["original"]',
            referencedPostIdsJson: "[]",
            referencedAuthorHandle: null,
            mediaTypesJson: null,
            rawResultJson: "{}",
            isTargetAuthor: 0,
          },
        ],
      );
      const sourceRecordId = recorded.targetPosts[0]?.id ?? 0;
      enqueueDelivery(context, {
        targetId: target,
        routeId: route.id,
        postId: repostId,
        postUrl: `https://x.com/author/status/${originalId}`,
        kindsJson: '["reposts"]',
        postCreatedAt: "2026-10-17T00:00:00.000Z",
        source: "internal_graphql",
        sourceRecordId,
        queuedAt: "2026-10-17T00:00:01.000Z",
      });
      for (const [attemptedAt, status] of [
        ["2026-10-17T00:00:02.000Z", "failed"],
        ["2026-10-17T00:00:40.000Z", "sent"],
        ["2026-10-17T00:05:00.000Z", "skipped_duplicate"],
      ] as const) {
        context.deliveries.record({
          source: "internal_graphql",
          sourceRecordId,
          routeId: route.id,
          attemptedAt,
          status,
          error: status === "failed" ? "Missing Access" : null,
        });
      }
      context.db
        .query("UPDATE delivery_queue SET state = 'sent', updated_at = '2026-10-17T00:00:41.000Z'")
        .run();
      const router = createAdminRouter({
        adminApiSecret: SECRET,
        read: inProcessReader(context),
        receiverStatuses: () => [],
      });

      const response = await router(
        await signedRequest(`http://localhost:3000/admin/posts/${originalId}`),
      );
      const body = (await response.json()) as {
        postIds: Array<{ postId: string }>;
        observations: { count: number };
        routes: Array<{
          channelId: string;
          queue: Array<{
            state: string;
            attempts: Array<{ status: string; error: string | null }>;
          }>;
        }>;
      };
      expect(body.postIds.map((entry) => entry.postId)).toEqual([originalId, repostId]);
      expect(body.observations.count).toBe(2);
      expect(body.routes.map((r) => r.channelId)).toEqual(["c1", "c2"]);
      expect(body.routes[0]?.queue).toMatchObject([
        {
          state: "sent",
          attempts: [
            { status: "failed", error: "Missing Access" },
            { status: "sent", error: null },
          ],
        },
      ]);
      expect(body.routes[1]?.queue).toEqual([]);
    } finally {
      context.db.close();
    }
  });

  test("元投稿の ID で引いたとき、元投稿の URL を持たない投稿先の行も、同じリポストの ID から返す", () => {
    const context = createTestContext();
    try {
      const targetId = addTarget(context);
      const originalId = recentPostId(-60_000);
      const repostId = recentPostId();
      for (const [channelId, postUrl] of [
        ["c1", `https://x.com/author/status/${originalId}`],
        ["c2", `https://x.com/example/status/${repostId}`],
      ] as const) {
        enqueueDelivery(context, {
          targetId,
          routeId: context.routes.add({ targetId, guildId: "g", channelId }).route.id,
          postId: repostId,
          postUrl,
          kindsJson: '["reposts"]',
          postCreatedAt: "2026-10-17T00:00:00.000Z",
          source: "internal_graphql",
          sourceRecordId: 1,
          queuedAt: "2026-10-17T00:00:01.000Z",
        });
      }

      const result = executeAdminRead(context, { op: "posts", postId: originalId, limit: 10 });
      const body = JSON.parse(result.body) as {
        routes: Array<{ channelId: string; queue: unknown[] }>;
      };
      expect(body.routes.map((route) => [route.channelId, route.queue.length])).toEqual([
        ["c1", 1],
        ["c2", 1],
      ]);
    } finally {
      context.db.close();
    }
  });

  test("送信履歴はキュー行ごとの配信元と、投入直後と最終更新直前の範囲だけから拾う", async () => {
    const context = createTestContext();
    try {
      const target = addTarget(context, { handle: "example" });
      const route = context.routes.add({ targetId: target, guildId: "g", channelId: "c1" }).route;
      const migrated = context.routes.add({
        targetId: target,
        guildId: "g",
        channelId: "c2",
      }).route;
      const originalId = recentPostId(-120_000);
      const firstRepost = recentPostId(-60_000);
      const secondRepost = recentPostId();
      const queued = "2026-10-15T00:00:00.000Z";
      const enqueue = (routeId: number, postId: string, postUrl: string, sourceRecordId: number) =>
        enqueueDelivery(context, {
          targetId: target,
          routeId,
          postId,
          postUrl,
          kindsJson: '["reposts"]',
          postCreatedAt: queued,
          source: "internal_graphql",
          sourceRecordId,
          queuedAt: queued,
        });
      const origin = addTarget(context, { handle: "Author" });
      context.routes.add({ targetId: origin, guildId: "g", channelId: "c3" });
      // 監視対象 Author の元投稿そのものは観測せず、example のリポストだけを観測する。
      const sighting = context.observations.recordObservation(
        {
          receiverId: addReceiver(context),
          targetId: target,
          fetchedAt: "2026-10-15T00:14:00.000Z",
          completedAt: "2026-10-15T00:14:00.000Z",
          queryId: "q",
          endpoint: "UserTweets",
          variablesJson: "{}",
          featuresJson: "{}",
          transactionId: null,
          responseStatus: 200,
          responseText: null,
          rateLimitLimit: null,
          rateLimitRemaining: null,
          rateLimitResetAt: null,
          error: null,
          parseError: null,
        },
        [
          {
            postId: firstRepost,
            createdAt: null,
            authorUserId: null,
            authorHandle: "example",
            typesJson: '["repost"]',
            referencedPostIdsJson: JSON.stringify([originalId]),
            referencedAuthorHandle: "author",
            mediaTypesJson: null,
            rawResultJson: "{}",
            isTargetAuthor: 1,
          },
        ],
      );
      const sightingId = sighting.targetPosts[0]?.id ?? 0;
      const notificationFor = (repostId: string) =>
        context.notifications.insertParsed({
          frameId: context.notifications.insertFrame({
            receiverId: 1,
            receivedAt: queued,
            rawText: "{}",
            messageType: null,
            channelId: null,
            version: null,
            encryptedData: null,
            headersJson: null,
          }),
          parsedAt: queued,
          parserVersion: "test",
          decryptedText: null,
          payloadJson: null,
          notificationKind: "post",
          postId: originalId,
          postUrl: `https://x.com/author/status/${originalId}`,
          authorHandle: null,
          notificationPostId: repostId,
          notificationTitle: null,
          targetId: target,
          parseError: null,
        });
      const firstNotification = notificationFor(firstRepost);
      const secondNotification = notificationFor(secondRepost);
      // キュー行自身の配信元 (501、502) の観測投稿は作らない。保持期間で元の観測が消えた状態にあたる。
      enqueue(route.id, firstRepost, `https://x.com/author/status/${originalId}`, 501);
      enqueue(route.id, secondRepost, `https://x.com/author/status/${originalId}`, 502);
      enqueue(migrated.id, firstRepost, `https://x.com/example/status/${firstRepost}`, 501);
      context.db
        .query(
          "UPDATE delivery_queue SET updated_at = '2026-10-17T00:00:00.000Z' WHERE source_record_id = 501",
        )
        .run();
      context.db
        .query(
          "UPDATE delivery_queue SET updated_at = '2026-10-15T00:30:00.000Z' WHERE source_record_id = 502",
        )
        .run();
      for (const [source, sourceRecordId, attemptedAt, status] of [
        ["internal_graphql", 501, "2026-10-15T00:10:00.000Z", "failed"],
        ["webpush", firstNotification, "2026-10-15T00:12:00.000Z", "failed"],
        ["internal_graphql", sightingId, "2026-10-15T00:15:00.000Z", "failed"],
        ["internal_graphql", 502, "2026-10-15T00:20:00.000Z", "sent"],
        ["webpush", secondNotification, "2026-10-15T00:25:00.000Z", "skipped_duplicate"],
        ["internal_graphql", 501, "2026-10-16T00:00:00.000Z", "failed"],
        ["internal_graphql", 501, "2026-10-16T23:50:00.000Z", "failed"],
      ] as const) {
        context.deliveries.record({
          source,
          sourceRecordId,
          routeId: route.id,
          attemptedAt,
          status,
        });
      }
      const router = createAdminRouter({
        adminApiSecret: SECRET,
        read: inProcessReader(context),
        receiverStatuses: () => [],
      });

      const response = await router(
        await signedRequest(`http://localhost:3000/admin/posts/${originalId}`),
      );
      const body = (await response.json()) as {
        routes: Array<{
          channelId: string;
          queue: Array<{ postId: string; attempts: Array<{ attemptedAt: string }> }>;
        }>;
      };
      const attemptsByPost = Object.fromEntries(
        (body.routes[0]?.queue ?? []).map((entry) => [
          entry.postId,
          entry.attempts.map((attempt) => attempt.attemptedAt),
        ]),
      );
      expect(attemptsByPost).toEqual({
        [firstRepost]: [
          "2026-10-15T00:10:00.000Z",
          "2026-10-15T00:12:00.000Z",
          "2026-10-15T00:15:00.000Z",
          "2026-10-16T23:50:00.000Z",
        ],
        [secondRepost]: ["2026-10-15T00:20:00.000Z", "2026-10-15T00:25:00.000Z"],
      });
      expect(body.routes.map((r) => r.channelId)).toEqual(["c1", "c2", "c3"]);
      expect(body.routes[1]?.queue.map((entry) => entry.postId)).toEqual([firstRepost]);
      expect(body.routes[2]?.queue).toEqual([]);
    } finally {
      context.db.close();
    }
  });

  test("シークレット未設定なら 503 を返す", async () => {
    const context = createTestContext();
    try {
      const router = createAdminRouter({
        adminApiSecret: undefined,
        read: inProcessReader(context),
        receiverStatuses: () => [],
      });
      expect(
        (await router(await signedRequest("http://localhost:3000/admin/metrics"))).status,
      ).toBe(503);
    } finally {
      context.db.close();
    }
  });
});
