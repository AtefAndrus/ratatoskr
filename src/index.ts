import { Events } from "discord.js";

import packageJson from "../package.json";
import { DiscordAlertSender } from "./bot/alertSender";
import { createBotClient } from "./bot/client";
import { registerCommands } from "./bot/commands";
import { createInteractionCreateHandler } from "./bot/events/interactionCreate";
import { onReady } from "./bot/events/ready";
import { DiscordChannelPostSender } from "./bot/postSender";
import { loadConfigFromEnvFiles } from "./config";
import { openDatabase } from "./db";
import { BacklogRepository } from "./db/repositories/backlog";
import { DeliveryRepository } from "./db/repositories/deliveries";
import { ExchangeRepository } from "./db/repositories/exchanges";
import { GuildSettingsRepository } from "./db/repositories/guildSettings";
import { InternalGraphqlRepository } from "./db/repositories/internalGraphql";
import { MaintenanceRepository } from "./db/repositories/maintenance";
import { NotificationRepository } from "./db/repositories/notifications";
import { ProcessRunRepository, type ProcessStopReason } from "./db/repositories/processRuns";
import { ReceiverRepository } from "./db/repositories/receivers";
import { RouteRepository } from "./db/repositories/routes";
import { TargetRepository } from "./db/repositories/targets";
import { createAdminRouter } from "./http/adminEndpoints";
import { createChildProcessAdminReader } from "./http/adminReadRunner";
import { startHttpServer } from "./http/server";
import { runRetentionLoop } from "./maintenance/retention";
import { DeliveryService } from "./services/deliveryService";
import { EmbedRepairService } from "./services/embedRepairService";
import { startProcessRun } from "./services/processRun";
import { ReceiverSupervisor } from "./services/receiverSupervisor";
import { WatchService } from "./services/watchService";
import { logger } from "./utils/logger";
import { metrics } from "./utils/metrics";
import { noteActivity, startStallWatch } from "./utils/stallWatch";
import { InternalGraphqlConfigurationProvider } from "./x/internalGraphqlConfiguration";

async function bootstrap(): Promise<void> {
  // DB を開く処理や HTTP サーバーの起動前の停止も捉えるよう、最初に監視を始める。
  const abortController = new AbortController();
  startStallWatch(abortController.signal);
  const config = loadConfigFromEnvFiles();
  logger.info("Configuration loaded", {
    nodeEnv: config.nodeEnv,
    internalPollEnabled: config.internalPollEnabled,
    adminAlerts: config.adminAlertChannelId !== undefined,
  });

  noteActivity("db.open");
  const db = openDatabase(config.databasePath);
  const processRun = startProcessRun(new ProcessRunRepository(db), packageJson.version);
  if (processRun !== null) {
    const heartbeat = setInterval(processRun.heartbeat, 60_000).unref();
    abortController.signal.addEventListener("abort", () => clearInterval(heartbeat), {
      once: true,
    });
  }
  metrics.attach({ databasePath: config.databasePath });
  const receivers = new ReceiverRepository(db, config.xWebBearerToken);
  const targets = new TargetRepository(db);
  const routes = new RouteRepository(db);
  const notifications = new NotificationRepository(db);
  const deliveries = new DeliveryRepository(db);
  const backlog = new BacklogRepository(db);
  const observations = new InternalGraphqlRepository(db);
  const exchanges = new ExchangeRepository(db);
  const maintenance = new MaintenanceRepository(db);
  const guildSettings = new GuildSettingsRepository(db);
  logger.info("Database initialized", { path: config.databasePath });

  const client = createBotClient();
  metrics.attach({ client });
  const postSender = new DiscordChannelPostSender(client);
  const embedRepair = new EmbedRepairService(postSender);
  noteActivity("delivery.recoverSending");
  const delivery = new DeliveryService(routes, deliveries, postSender, guildSettings, embedRepair);
  const supervisor = new ReceiverSupervisor({
    receivers,
    targets,
    exchanges,
    notifications,
    observations,
    backlog,
    delivery,
    internalGraphqlConfiguration: new InternalGraphqlConfigurationProvider((exchange) => {
      noteActivity(`exchanges.record ${exchange.source}`);
      return exchanges.record({ ...exchange, receiverId: null, requestSummaryJson: null });
    }),
    internalPollEnabled: config.internalPollEnabled,
    ...(config.adminAlertChannelId === undefined
      ? {}
      : { alerts: new DiscordAlertSender(client, config.adminAlertChannelId) }),
  });
  const watchService = new WatchService(receivers, targets, routes, supervisor, guildSettings);

  client.once(Events.ClientReady, () => onReady(client));
  const onInteractionCreate = createInteractionCreateHandler(watchService);
  client.on(Events.InteractionCreate, (interaction) => {
    void onInteractionCreate(interaction);
  });

  await registerCommands(config.discordApplicationId, config.discordToken);
  logger.info("Slash commands registered");
  await client.login(config.discordToken);

  const httpServer = startHttpServer({
    client,
    port: config.healthPort,
    receiverStatuses: () => supervisor.statuses(),
    adminRouter: createAdminRouter({
      adminApiSecret: config.adminApiSecret,
      read: createChildProcessAdminReader(),
      receiverStatuses: () => supervisor.statuses(),
    }),
  });

  const backgroundTasks = [
    supervisor.run(abortController.signal),
    delivery.run(abortController.signal),
    embedRepair.run(abortController.signal),
    runRetentionLoop({
      maintenance,
      rawRetentionDays: config.rawRetentionDays,
      retentionDays: config.retentionDays,
      auditRetentionDays: config.auditRetentionDays,
      signal: abortController.signal,
    }),
  ];
  const background = Promise.all(backgroundTasks);

  let shuttingDown = false;
  const shutdown = (reason: ProcessStopReason): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info("Shutting down", { reason });
    abortController.abort();
    void Promise.allSettled(backgroundTasks).then(async (results) => {
      for (const result of results) {
        if (result.status === "rejected") {
          logger.error("Background task failed during shutdown", { error: result.reason });
        }
      }
      await httpServer.stop();
      await client.destroy();
      processRun?.stop(reason);
      db.close();
      logger.info("Shutdown complete");
      process.exit();
    });
  };
  process.on("SIGINT", () => {
    shutdown("SIGINT");
  });
  process.on("SIGTERM", () => {
    shutdown("SIGTERM");
  });
  process.on("unhandledRejection", (reason: unknown) => {
    logger.error("Unhandled rejection", { reason });
  });
  process.on("uncaughtException", (error: Error) => {
    logger.error("Uncaught exception, shutting down", { error });
    shutdown("uncaughtException");
  });

  try {
    await background;
  } catch (error) {
    if (shuttingDown) return;
    logger.error("Background task failed, shutting down", { error });
    // 受信の監督などが例外で終わっても、Discord の接続と HTTP サーバーが残ってプロセスは終わらず、
    // /health が 200 のまま中継だけが止まる。配信の完了を待つ通常の停止処理を通して終了し、コンテナを起動し直させる。
    process.exitCode = 1;
    shutdown("backgroundTaskFailed");
    // 停止処理は背景の処理の終了を期限なしで待つ。SIGTERM なら Kubernetes が猶予の 30 秒の後に強制終了するが、
    // ここでは誰も止めないので、Discord の 429 の再試行などで待ちが終わらなくても同じ 30 秒で終了する。
    // 受信の監督は配下の受信ループの終了を待ってから reject するので、その間はここに来ず期限も始まらない。
    // 失敗を検知した時点を受信の監督から知らせる仕組みまでは足さず、送信が終わるまで終了が遅れる場合を受け入れる。
    setTimeout(() => {
      logger.error("Shutdown after background task failure timed out");
      process.exit(1);
    }, 30_000).unref();
  }
}

bootstrap().catch((error: unknown) => {
  logger.error("ratatoskr failed to start", { error });
  // exitCode だけでは、監視のタイマーや起動途中の Discord の接続が残ってプロセスが終わらない。
  // ここに来るのは停止処理を登録する前の失敗だけなので、待つべき配信は無い。
  process.exit(1);
});
