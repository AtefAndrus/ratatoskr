import { setTimeout as delay } from "node:timers/promises";

import {
  EXPIRING_AUDIT_TABLES,
  OBSERVATION_DELETE_BATCH_SIZE,
  RAW_TEXT_TABLES,
  type MaintenanceRepository,
  type RetentionCursor,
  type RetentionResult,
} from "../db/repositories/maintenance";
import { logger } from "../utils/logger";
import { noteActivity } from "../utils/stallWatch";

const RETENTION_INTERVAL_MS = 60 * 60_000;
/**
 * 1 トランザクションで本文を落とす行数。観測 1 件に投稿が十数行付くので、これで 2,000 行前後に収まる。
 * 1,000 にしないのは、本番の 1 時間ぶん (約 480 観測、本文は 1 件 200KB 前後) が 1 トランザクションに収まり、
 * 毎時イベントループが約 2.2 秒止まったため。
 */
const RAW_TEXT_BATCH_SIZE = 100;

/**
 * 本文と成功観測の整理でたどり終えた位置。プロセス内だけに持ち、起動直後の 1 回は先頭から小分けに走査し直す。
 * 消えた行や使い回された id の範囲は、時刻の索引をたどるので読まない。
 */
export type RetentionWatermarks = Map<string, RetentionCursor>;

/**
 * 保持期間の整理を小さなトランザクションに分けて行い、その合間にイベントループへ処理を返す。
 * 本文の整理と成功観測の削除は、前回たどり終えた位置から先だけを見る。
 */
export async function applyRetentionInChunks(input: {
  maintenance: MaintenanceRepository;
  rawBefore: string;
  rowsBefore: string;
  auditBefore: string;
  watermarks: RetentionWatermarks;
  signal?: AbortSignal;
  yieldToEventLoop?: () => Promise<void>;
}): Promise<RetentionResult> {
  const yieldToEventLoop = input.yieldToEventLoop ?? (() => delay(0));
  const aborted = () => input.signal?.aborted === true;
  const result: RetentionResult = { rawTextCleared: 0, rowsDeleted: 0 };
  for (const spec of RAW_TEXT_TABLES) {
    for (;;) {
      if (aborted()) return result;
      noteActivity(`retention.clearRawTextBatch ${spec.table}`);
      const batch = input.maintenance.clearRawTextBatch(
        spec,
        input.rawBefore,
        input.watermarks.get(spec.table) ?? null,
        RAW_TEXT_BATCH_SIZE,
      );
      if (batch.last === null) break;
      result.rawTextCleared += batch.cleared;
      input.watermarks.set(spec.table, batch.last);
      await yieldToEventLoop();
      if (batch.scanned < RAW_TEXT_BATCH_SIZE) break;
    }
  }
  const successfulObservations = "successfulObservations";
  for (;;) {
    if (aborted()) return result;
    noteActivity("retention.deleteSuccessfulObservationsBatch");
    const batch = input.maintenance.deleteSuccessfulObservationsBatch(
      input.rowsBefore,
      input.watermarks.get(successfulObservations) ?? null,
      OBSERVATION_DELETE_BATCH_SIZE,
    );
    if (batch.last === null) break;
    result.rowsDeleted += batch.deleted;
    input.watermarks.set(successfulObservations, batch.last);
    await yieldToEventLoop();
    if (batch.scanned < OBSERVATION_DELETE_BATCH_SIZE) break;
  }
  for (const spec of EXPIRING_AUDIT_TABLES) {
    for (;;) {
      if (aborted()) return result;
      noteActivity(`retention.deleteExpiredBatch ${spec.table}`);
      const deleted = input.maintenance.deleteExpiredBatch(spec, input.auditBefore, spec.batchSize);
      result.rowsDeleted += deleted;
      await yieldToEventLoop();
      if (deleted < spec.batchSize) break;
    }
  }
  return result;
}

export async function runRetentionLoop(input: {
  maintenance: MaintenanceRepository;
  rawRetentionDays: number;
  retentionDays: number;
  auditRetentionDays: number;
  signal: AbortSignal;
}): Promise<void> {
  const watermarks: RetentionWatermarks = new Map();
  while (!input.signal.aborted) {
    try {
      const now = Date.now();
      const result = await applyRetentionInChunks({
        maintenance: input.maintenance,
        rawBefore: new Date(now - input.rawRetentionDays * 86_400_000).toISOString(),
        rowsBefore: new Date(now - input.retentionDays * 86_400_000).toISOString(),
        auditBefore: new Date(now - input.auditRetentionDays * 86_400_000).toISOString(),
        watermarks,
        signal: input.signal,
      });
      if (result.rawTextCleared > 0 || result.rowsDeleted > 0) {
        logger.info("Retention applied", { ...result, durationMs: Date.now() - now });
      }
    } catch (error) {
      logger.error("Retention failed", { error });
    }
    await delay(RETENTION_INTERVAL_MS, undefined, { signal: input.signal }).catch(() => undefined);
  }
}
