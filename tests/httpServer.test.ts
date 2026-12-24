import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import type { Client } from "discord.js";

import { startHttpServer } from "../src/http/server";

const discord = { ready: true, ping: 42 };
let server: ReturnType<typeof startHttpServer>;

beforeEach(() => {
  Object.assign(discord, { ready: true, ping: 42 });
  // 本番の待ち受けはすべてのインターフェースに開くので、テストの間だけ localhost に閉じる
  const serve = Bun.serve;
  const serveSpy = spyOn(Bun, "serve").mockImplementation(((
    options: Bun.Serve.Options<undefined>,
  ) => serve({ ...options, hostname: "127.0.0.1" } as typeof options)) as typeof Bun.serve);
  try {
    server = startHttpServer({
      client: {
        isReady: () => discord.ready,
        ws: {
          get ping() {
            return discord.ping;
          },
        },
      } as unknown as Client,
      port: 0,
      receiverStatuses: () => [],
      adminRouter: async (request) => new Response(`admin ${new URL(request.url).pathname}`),
    });
  } finally {
    serveSpy.mockRestore();
  }
});

afterEach(async () => {
  await server.stop(true);
});

const get = async (path: string): Promise<Response> => await fetch(new URL(path, server.url));

describe("HTTP サーバー", () => {
  test("/health は、Discord につながっている間だけ 200 を返す", async () => {
    const healthy = await get("/health");
    expect(healthy.status).toBe(200);
    expect(await healthy.json()).toMatchObject({
      status: "ok",
      discord: { connected: true, ping: 42 },
    });

    Object.assign(discord, { ready: false, ping: -1 });
    const unhealthy = await get("/health");
    expect(unhealthy.status).toBe(503);
    expect(await unhealthy.json()).toMatchObject({
      status: "unhealthy",
      discord: { connected: false, ping: null },
    });
  });

  test("/admin/ の下は管理 API へ渡し、ほかのパスは 404 にする", async () => {
    expect(await (await get("/admin/metrics")).text()).toBe("admin /admin/metrics");
    expect((await get("/metrics")).status).toBe(404);
  });
});
