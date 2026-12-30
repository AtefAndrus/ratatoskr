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
  ].map(async (task) => {
    try {
      await task;
    } catch (error) {
      logger.error("Background task failed", { error });
      throw error;
    }
  });
  const shutdown = createShutdown(abortController, backgroundTasks, async (reason) => {
    await httpServer.stop();
    await client.destroy();
    delivery.saveUnsavedOutcomes();
    processRun?.stop(reason);
    db.close();
  });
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
    await Promise.all(backgroundTasks);
  } catch {
    shutdown("backgroundTaskFailed");
  }
}

export function createShutdown(
  abortController: AbortController,
  backgroundTasks: Promise<unknown>[],
  cleanup: (reason: ProcessStopReason) => Promise<void>,
) {
  let shuttingDown = false;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  return (reason: ProcessStopReason): void => {
    // 内部エラーでは SIGTERM と違って外部からの強制終了を当てにできない。
    if ((reason === "uncaughtException" || reason === "backgroundTaskFailed") && !deadline) {
      process.exitCode = 1;
      deadline = setTimeout(() => {
        logger.error("Shutdown timed out");
        process.exit(1);
      }, 30_000);
      deadline.unref();
    }
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info("Shutting down", { reason });
    abortController.abort();
    void Promise.allSettled(backgroundTasks)
      .then(async () => {
        await cleanup(reason);
        logger.info("Shutdown complete");
        process.exit();
      })
      .catch((error: unknown) => {
        logger.error("Shutdown failed", { error });
        process.exit(1);
      });
  };
}

if (import.meta.main)
  bootstrap().catch((error: unknown) => {
    logger.error("ratatoskr failed to start", { error });
    // exitCode だけでは、監視のタイマーや起動途中の Discord の接続が残ってプロセスが終わらない。
    // ここに来るのは停止処理を登録する前の失敗だけなので、待つべき配信は無い。
    process.exit(1);
  });
