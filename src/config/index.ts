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
        if (key === "DATABASE_PATH" ? process.env[key] === undefined : !process.env[key]) {
          process.env[key] = value;
        }
      }
    } catch {
      // 読めないファイルは無視する
    }
  }
}

export function databasePathFrom(value: string | undefined): string {
  if (value === undefined) return "data/ratatoskr.db";
  // bun:sqlite はファイル名の前後の空白を削り、残りが空なら再起動で消える一時の DB を開く。
  // 空の値を既定値に読み替えないのは、設定の誤りが空の DB として見えるためである。
  const path = value.trim();
  if (path === "") {
    throw new Error("DATABASE_PATH が空です。既定の場所を使うときは、変数を削除してください。");
  }
  return path;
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
  databasePath: z.string(),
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

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return configSchema.parse({
    discordToken: env.DISCORD_TOKEN,
    discordApplicationId: env.DISCORD_APPLICATION_ID,
    nodeEnv: env.NODE_ENV ?? "development",
    databasePath: databasePathFrom(env.DATABASE_PATH),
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
