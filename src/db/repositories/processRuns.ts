import type { Database } from "bun:sqlite";

export interface ProcessRunView {
  id: number;
  startedAt: string;
  version: string;
  lastSeenAt: string;
  stoppedAt: string | null;
  stopReason: string | null;
}

export type ProcessStopReason = "SIGTERM" | "SIGINT" | "uncaughtException" | "backgroundTaskFailed";

export class ProcessRunRepository {
  constructor(private readonly db: Database) {}

  start(version: string, now: Date): number {
    const row = this.db
      .query(
        `INSERT INTO process_runs (version, started_at, last_seen_at)
         VALUES ($version, $now, $now) RETURNING id`,
      )
      .get({ version, now: now.toISOString() }) as { id: number };
    return row.id;
  }

  heartbeat(id: number, now: Date): void {
    this.db
      .query("UPDATE process_runs SET last_seen_at = $now WHERE id = $id")
      .run({ id, now: now.toISOString() });
  }

  stop(id: number, reason: ProcessStopReason, now: Date): void {
    this.db
      .query("UPDATE process_runs SET stopped_at = $now, stop_reason = $reason WHERE id = $id")
      .run({ id, reason, now: now.toISOString() });
  }

  listRecent(limit: number, before?: number): ProcessRunView[] {
    return this.db
      .query(
        `SELECT id, started_at AS startedAt, version, last_seen_at AS lastSeenAt,
                stopped_at AS stoppedAt, stop_reason AS stopReason
         FROM process_runs ${before === undefined ? "" : "WHERE id < $before"}
         ORDER BY id DESC LIMIT $limit`,
      )
      .all(before === undefined ? { limit } : { limit, before }) as ProcessRunView[];
  }
}
