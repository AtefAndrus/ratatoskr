import { Status, type Client } from "discord.js";

import packageJson from "../../package.json";
import type { ReceiverStatus } from "../services/receiverSupervisor";
import { logger } from "../utils/logger";

export interface HealthStatus {
  status: "ok" | "unhealthy";
  discord: { connected: boolean; ping: number | null };
  receivers: Array<Pick<ReceiverStatus, "label" | "autopushConnected" | "lastNotificationAt">>;
  uptime: number;
  /** デプロイ後の確認で、新しい版のプロセスに切り替わったかを見分けるのに使う。 */
  version: string;
  /**
   * HTTP サーバーの起動時刻。DB の初期化と Discord へのログインの後なので、プロセスの起動より遅い。
   * デプロイ後の確認は、これがデプロイ前に読んだ `now` より後のプロセスだけを新しいとみなす。遅い側にずれても誤判定しない。
   */
  startedAt: string;
  /** 応答した時点のサーバーの時刻。デプロイ後の確認が、ランナーの時計を使わずに新旧のプロセスを見分ける基準にする。 */
  now: string;
}

export interface HttpServerOptions {
  client: Client;
  port: number;
  receiverStatuses: () => ReceiverStatus[];
  adminRouter: (req: Request) => Promise<Response>;
}

/**
 * /health は Discord 接続だけで判定する。AutoPush の再接続はプロセス内で完結するため、
 * その最中にコンテナを再起動しても回復が早まらない。受信状態は本文に載せて観測できるようにする。
 */
export function startHttpServer(options: HttpServerOptions): ReturnType<typeof Bun.serve> {
  const startedAt = Date.now();
  const httpServer = Bun.serve({
    port: options.port,
    async fetch(req, server) {
      const url = new URL(req.url);
      if (url.pathname === "/health") {
        const { client } = options;
        const connected =
          client.isReady() &&
          client.ws.shards.size > 0 &&
          client.ws.shards.every((shard) => shard.status === Status.Ready);
        const ping = options.client.ws.ping;
        const body: HealthStatus = {
          status: connected ? "ok" : "unhealthy",
          discord: { connected, ping: ping >= 0 ? ping : null },
          receivers: options.receiverStatuses().map((status) => ({
            label: status.label,
            autopushConnected: status.autopushConnected,
            lastNotificationAt: status.lastNotificationAt,
          })),
          uptime: Math.floor((Date.now() - startedAt) / 1000),
          version: packageJson.version,
          startedAt: new Date(startedAt).toISOString(),
          now: new Date().toISOString(),
        };
        return new Response(JSON.stringify(body), {
          status: connected ? 200 : 503,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.pathname.startsWith("/admin/")) {
        server.timeout(req, 25);
        return await options.adminRouter(req);
      }
      return new Response("Not Found", { status: 404 });
    },
  });
  logger.info("HTTP server started", { port: options.port });
  return httpServer;
}
