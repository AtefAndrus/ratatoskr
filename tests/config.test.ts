import { describe, expect, test } from "bun:test";

import { loadConfig } from "../src/config";
import { X_WEB_BEARER_TOKEN } from "../src/x/credentials";

describe("loadConfig", () => {
  test("必須値以外は既定値で埋める", () => {
    const config = loadConfig({ DISCORD_TOKEN: "t", DISCORD_APPLICATION_ID: "a" });
    expect(config).toMatchObject({
      nodeEnv: "development",
      databasePath: "data/ratatoskr.db",
      healthPort: 3000,
      adminApiSecret: undefined,
      internalPollEnabled: true,
      rawRetentionDays: 1,
      retentionDays: 30,
      auditRetentionDays: 120,
      xWebBearerToken: X_WEB_BEARER_TOKEN,
    });
  });

  test("3 つの保持日数は 1 日以上の整数で、互いに独立している", () => {
    const env = { DISCORD_TOKEN: "t", DISCORD_APPLICATION_ID: "a" };
    const defaults = { rawRetentionDays: 1, retentionDays: 30, auditRetentionDays: 120 };
    for (const [name, key] of [
      ["RAW_RETENTION_DAYS", "rawRetentionDays"],
      ["RETENTION_DAYS", "retentionDays"],
      ["AUDIT_RETENTION_DAYS", "auditRetentionDays"],
    ] as const) {
      expect(loadConfig({ ...env, [name]: "2" })).toMatchObject({ ...defaults, [key]: 2 });
      expect(loadConfig({ ...env, [name]: "1" })[key]).toBe(1);
      for (const value of ["0", "-1", "1.5", "invalid"]) {
        expect(() => loadConfig({ ...env, [name]: value })).toThrow(`"${key}"`);
      }
    }
  });

  test("真偽値は true、1、yes、on を真、false、0、no、off を偽とし、大文字と前後の空白を問わない", () => {
    const env = { DISCORD_TOKEN: "t", DISCORD_APPLICATION_ID: "a" };
    for (const [enabled, values] of [
      [true, ["true", "1", "yes", "on", " TRUE "]],
      [false, ["false", "0", "no", "off", " FALSE "]],
    ] as const) {
      for (const value of values) {
        expect(loadConfig({ ...env, INTERNAL_POLL_ENABLED: value }).internalPollEnabled).toBe(
          enabled,
        );
      }
    }
  });

  test("通知先のチャンネルは値をそのまま使い、空文字なら未設定にする", () => {
    const env = { DISCORD_TOKEN: "t", DISCORD_APPLICATION_ID: "a" };
    expect(loadConfig({ ...env, ADMIN_ALERT_CHANNEL_ID: "9" }).adminAlertChannelId).toBe("9");
    expect(loadConfig({ ...env, ADMIN_ALERT_CHANNEL_ID: "" }).adminAlertChannelId).toBeUndefined();
  });

  test("真偽値と数値の文字列を解釈する", () => {
    const config = loadConfig({
      DISCORD_TOKEN: "t",
      DISCORD_APPLICATION_ID: "a",
      INTERNAL_POLL_ENABLED: "off",
      RAW_RETENTION_DAYS: "7",
      HEALTH_PORT: "8080",
      ADMIN_API_SECRET: "",
    });
    expect(config.internalPollEnabled).toBe(false);
    expect(config.rawRetentionDays).toBe(7);
    expect(config.healthPort).toBe(8080);
    expect(config.adminApiSecret).toBeUndefined();
    expect(() =>
      loadConfig({
        DISCORD_TOKEN: "t",
        DISCORD_APPLICATION_ID: "a",
        INTERNAL_POLL_ENABLED: "maybe",
      }),
    ).toThrow();
    expect(() => loadConfig({ DISCORD_APPLICATION_ID: "a" })).toThrow();
  });
});
