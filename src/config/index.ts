import { existsSync, readFileSync } from "node:fs";

import { z } from "zod";

import { X_WEB_BEARER_TOKEN } from "../x/credentials";

/**
 * .env を手動で読む。`bun run` 経由では Bun の自動読み込みが効かないケースがある。
 * See: https://github.com/oven-sh/bun/issues/23962
 */
export function loadEnvFile(): void {
  for (const envFile of [".env.local", ".env"]) {
    if (!existsSync(envFile)) continue;
    try {
      const content = readFileSync(envFile, "utf-8");
      for (const line of content.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const eqIndex = trimmed.indexOf("=");
        if (eqIndex === -1) continue;
        const key = trimmed.slice(0, eqIndex).trim();
        let value = trimmed.slice(eqIndex + 1).trim();
        if (
          (value.startsWith('"') && value.endsWith('"')) ||
          (value.startsWith("'") && value.endsWith("'"))
        ) {
          value = value.slice(1, -1);
        }
        if (!process.env[key]) {
          process.env[key] = value;
        }
      }
    } catch {
      // 読めないファイルは無視する
    }
  }
}

const booleanString = z
  .string()
  .transform((value) => value.trim().toLowerCase())
  .pipe(z.enum(["true", "false", "1", "0", "yes", "no", "on", "off"]))
  .transform((value) => value === "true" || value === "1" || value === "yes" || value === "on");

const configSchema = z.object({
  discordToken: z.string().min(1),
  discordApplicationId: z.string().min(1),
  nodeEnv: z.enum(["development", "production"]).default("development"),
  databasePath: z.string().min(1).default("data/ratatoskr.db"),
  healthPort: z.coerce.number().int().min(1).max(65535).default(3000),
  adminApiSecret: z.string().min(1).optional(),
  adminAlertChannelId: z.string().min(1).optional(),
  internalPollEnabled: booleanString.default(true),
  rawRetentionDays: z.coerce.number().int().min(1).default(1),
  retentionDays: z.coerce.number().int().min(1).default(30),
  auditRetentionDays: z.coerce.number().int().min(1).default(120),
  xWebBearerToken: z.string().min(1).default(X_WEB_BEARER_TOKEN),
});

export type AppConfig = z.infer<typeof configSchema>;

export interface EnvVarDefinition {
  name: string;
  required: boolean;
  description: string;
  default?: string;
}

// README と .env.example の元になる定義。値の検証は configSchema が担う。
export const envVarDefinitions: EnvVarDefinition[] = [
  { name: "DISCORD_TOKEN", required: true, description: "Discord Bot Token" },
  { name: "DISCORD_APPLICATION_ID", required: true, description: "Discord Application ID" },
  {
    name: "NODE_ENV",
    required: false,
    description: "動作モード (development または production)",
    default: "development",
  },
  {
    name: "DATABASE_PATH",
    required: false,
    description: "SQLite パス。受信アカウントの認証情報と Web Push 鍵もここに保存する",
    default: "data/ratatoskr.db",
  },
  {
    name: "HEALTH_PORT",
    required: false,
    description: "HTTP ポート (/health, /admin/*)",
    default: "3000",
  },
  {
    name: "ADMIN_API_SECRET",
    required: false,
    description: "管理 API の HMAC 共通シークレット (未設定時は /admin/* が 503)",
  },
  {
    name: "ADMIN_ALERT_CHANNEL_ID",
    required: false,
    description: "受信アカウントの認証切れを知らせる Discord チャンネル ID (未設定時は通知しない)",
  },
  {
    name: "INTERNAL_POLL_ENABLED",
    required: false,
    description: "X 内部 GraphQL による返信補完ポーリングを行うか",
    default: "true",
  },
  {
    name: "RAW_RETENTION_DAYS",
    required: false,
    description: "生応答本文 (GraphQL 応答、暗号文、投稿の生 JSON) を保持する日数",
    default: "1",
  },
  {
    name: "RETENTION_DAYS",
    required: false,
    description: "成功した内部 GraphQL 観測を保持する日数",
    default: "30",
  },
  {
    name: "AUDIT_RETENTION_DAYS",
    required: false,
    description: "失敗した観測、Web Push 通知、送信履歴、外部とのやり取りを保持する日数",
    default: "120",
  },
  {
    name: "X_WEB_BEARER_TOKEN",
    required: false,
    description: "X Web クライアントの公開 Bearer。既定値は X が長期間使い続けている値",
    default: "(組み込み値)",
  },
];

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return configSchema.parse({
    discordToken: env.DISCORD_TOKEN,
    discordApplicationId: env.DISCORD_APPLICATION_ID,
    nodeEnv: env.NODE_ENV ?? "development",
    databasePath: env.DATABASE_PATH,
    healthPort: env.HEALTH_PORT,
    adminApiSecret: env.ADMIN_API_SECRET || undefined,
    adminAlertChannelId: env.ADMIN_ALERT_CHANNEL_ID || undefined,
    internalPollEnabled: env.INTERNAL_POLL_ENABLED,
    rawRetentionDays: env.RAW_RETENTION_DAYS,
    retentionDays: env.RETENTION_DAYS,
    auditRetentionDays: env.AUDIT_RETENTION_DAYS,
    xWebBearerToken: env.X_WEB_BEARER_TOKEN || undefined,
  });
}

export function loadConfigFromEnvFiles(): AppConfig {
  loadEnvFile();
  return loadConfig();
}
