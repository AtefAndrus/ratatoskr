import type { Database, SQLQueryBindings } from "bun:sqlite";

import { openDatabase } from "../../src/db";
import { BacklogRepository } from "../../src/db/repositories/backlog";
import { DeliveryRepository, type NewQueuedDelivery } from "../../src/db/repositories/deliveries";
import { ExchangeRepository } from "../../src/db/repositories/exchanges";
import { GuildSettingsRepository } from "../../src/db/repositories/guildSettings";
import { InternalGraphqlRepository } from "../../src/db/repositories/internalGraphql";
import { MaintenanceRepository } from "../../src/db/repositories/maintenance";
import { NotificationRepository } from "../../src/db/repositories/notifications";
import { ProcessRunRepository } from "../../src/db/repositories/processRuns";
import { ReceiverRepository } from "../../src/db/repositories/receivers";
import { RouteRepository } from "../../src/db/repositories/routes";
import { TargetRepository } from "../../src/db/repositories/targets";
import type { DiscordPostSender, SentPost } from "../../src/services/deliveryService";

export interface TestContext {
  db: Database;
  receivers: ReceiverRepository;
  targets: TargetRepository;
  routes: RouteRepository;
  notifications: NotificationRepository;
  deliveries: DeliveryRepository;
  backlog: BacklogRepository;
  observations: InternalGraphqlRepository;
  exchanges: ExchangeRepository;
  maintenance: MaintenanceRepository;
  processRuns: ProcessRunRepository;
  guildSettings: GuildSettingsRepository;
}

export function createTestContext(
  db: Database = openDatabase(":memory:"),
): TestContext & Disposable {
  return {
    db,
    [Symbol.dispose]: () => db.close(),
    receivers: new ReceiverRepository(db, "default-bearer"),
    targets: new TargetRepository(db),
    routes: new RouteRepository(db),
    notifications: new NotificationRepository(db),
    deliveries: new DeliveryRepository(db),
    backlog: new BacklogRepository(db),
    observations: new InternalGraphqlRepository(db),
    exchanges: new ExchangeRepository(db),
    maintenance: new MaintenanceRepository(db),
    processRuns: new ProcessRunRepository(db),
    guildSettings: new GuildSettingsRepository(db),
  };
}

export function createRecordingSender(): DiscordPostSender & { sent: string[] } {
  const sent: string[] = [];
  return {
    sent,
    async sendPostUrl(channelId: string, postUrl: string): Promise<SentPost> {
      sent.push(`${channelId}:${postUrl}`);
      return { messageId: `message-${sent.length}`, embedLinks: null };
    },
  };
}

export function addReceiver(context: TestContext, label = "receiver-a"): number {
  return context.receivers.add(label, { authToken: "auth", csrfToken: "csrf" }).id;
}

export function addTarget(
  context: TestContext,
  input: { userId?: string; handle: string; displayName?: string } = { handle: "example" },
): number {
  return context.targets.upsert({
    userId: input.userId ?? `user-${input.handle}`,
    handle: input.handle,
    displayName: input.displayName ?? input.handle,
  }).id;
}

export function enqueueDelivery(context: TestContext, input: NewQueuedDelivery): void {
  context.deliveries.enqueueBatch([input], () => {});
}

/**
 * 投稿 ID から投稿時刻を復元して経路の作成時刻と比べるため、実在しうる snowflake を作る。
 * 固定値では経路の作成より前の投稿になり、判定したい条件と関係なく落ちる。
 */
export function recentPostId(offsetMs = 0): string {
  return String((BigInt(Date.now() + offsetMs - 1_288_834_974_657) << 22n) + 1n);
}

export function setRouteCreatedAt(context: TestContext, targetId: number, createdAt: string): void {
  context.db
    .query("UPDATE routes SET created_at = $createdAt WHERE target_id = $targetId")
    .run({ targetId, createdAt });
}

/** 指定した時刻の投稿に合う Snowflake を作る。 */
export function postIdAt(createdAt: string): string {
  return String(BigInt(Date.parse(createdAt) - 1_288_834_974_657) << 22n);
}

/**
 * `run` の中で `db.query` に同期で渡された SQL を集める。
 * 条件の書き方を変えた変更にも、そのまま実行計画の確認をかけられる。
 */
export function recordSql(db: Database, run: () => void): string[] {
  const issued: string[] = [];
  const query = db.query.bind(db);
  db.query = (sql: string) => {
    issued.push(sql);
    return query(sql);
  };
  try {
    run();
  } finally {
    db.query = query;
  }
  return issued;
}

export function queryPlan(db: Database, sql: string, ...bindings: SQLQueryBindings[]): string[] {
  const rows = db.query(`EXPLAIN QUERY PLAN ${sql}`).all(...bindings) as Array<{ detail: string }>;
  return rows.map((row) => row.detail);
}
