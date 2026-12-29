import type { Database } from "bun:sqlite";

import { normalizeHandle } from "../handle";
import type { ReceiverRecord } from "./receivers";

export interface TargetRecord {
  id: number;
  userId: string;
  /** 最後に観測したユーザー名。別のアカウントに移っていることがあり、同じ値の行が複数ありうる。 */
  handle: string;
  displayName: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

/** X で照会して得た、監視対象として保存する内容。 */
export type NewTarget = Pick<TargetRecord, "userId" | "handle" | "displayName">;

interface RawTarget extends Omit<TargetRecord, "enabled"> {
  enabled: number;
}

const SELECT_TARGET = `
  SELECT id, user_id AS userId, handle, display_name AS displayName, enabled,
         created_at AS createdAt, updated_at AS updatedAt
  FROM watch_targets
`;

function toRecord(row: RawTarget): TargetRecord {
  return { ...row, enabled: row.enabled === 1 };
}

export class TargetRepository {
  constructor(private readonly db: Database) {}

  upsert(input: NewTarget): TargetRecord {
    const row = this.db
      .query(
        `INSERT INTO watch_targets (user_id, handle, display_name)
         VALUES ($userId, $handle, $displayName)
         ON CONFLICT (user_id) DO UPDATE SET
           handle = excluded.handle,
           display_name = excluded.display_name,
           enabled = 1,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         RETURNING id`,
      )
      .get({
        userId: input.userId,
        handle: normalizeHandle(input.handle),
        displayName: input.displayName.trim(),
      }) as { id: number };
    return this.getById(row.id)!;
  }

  getById(id: number): TargetRecord | null {
    const row = this.db.query(`${SELECT_TARGET} WHERE id = $id`).get({ id }) as RawTarget | null;
    return row === null ? null : toRecord(row);
  }

  getByUserId(userId: string): TargetRecord | null {
    const row = this.db
      .query(`${SELECT_TARGET} WHERE user_id = $userId`)
      .get({ userId }) as RawTarget | null;
    return row === null ? null : toRecord(row);
  }

  listByHandle(handle: string): TargetRecord[] {
    return (
      this.db
        .query(`${SELECT_TARGET} WHERE handle = $handle ORDER BY id`)
        .all({ handle: normalizeHandle(handle) }) as RawTarget[]
    ).map(toRecord);
  }

  /**
   * X 側の設定が済んだ監視対象を、設定済みの記録と投稿先と一緒に保存する。
   * 途中で失敗したときに、投稿先の無い監視対象や、絞り込みの無い投稿先を残さない。
   */
  register<Route>(
    input: NewTarget,
    receiver: ReceiverRecord,
    saveRoute: (target: TargetRecord) => Route,
  ): { target: TargetRecord; route: Route } {
    return this.db
      .transaction(() => {
        const target = this.upsert(input);
        this.markReceiverConfigured(receiver, target.id);
        return { target, route: saveRoute(target) };
      })
      .immediate();
  }

  /**
   * 投稿先を外し、投稿先が残らなければ監視も止める。
   * 途中で失敗したときに、投稿先が無いのに監視だけが続く状態を残さない。
   */
  unregister(
    id: number,
    removeRoute: () => { removed: boolean; remaining: number },
  ): { removed: boolean; disabled: boolean } {
    return this.db
      .transaction(() => {
        const { removed, remaining } = removeRoute();
        const disabled = remaining === 0;
        if (disabled) this.setEnabled(id, false);
        return { removed, disabled };
      })
      .immediate();
  }

  listAll(): TargetRecord[] {
    return (this.db.query(`${SELECT_TARGET} ORDER BY id`).all() as RawTarget[]).map(toRecord);
  }

  listEnabled(): TargetRecord[] {
    return (
      this.db.query(`${SELECT_TARGET} WHERE enabled = 1 ORDER BY id`).all() as RawTarget[]
    ).map(toRecord);
  }

  setEnabled(id: number, enabled: boolean): void {
    this.db
      .query(
        `UPDATE watch_targets SET enabled = $enabled, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = $id`,
      )
      .run({ id, enabled: enabled ? 1 : 0 });
  }

  updateNames(id: number, names: Pick<TargetRecord, "handle" | "displayName">): void {
    this.db
      .query(
        `UPDATE watch_targets
         SET handle = $handle, display_name = $displayName, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = $id`,
      )
      .run({
        id,
        handle: normalizeHandle(names.handle),
        displayName: names.displayName.trim(),
      });
  }

  markReceiverConfigured(receiver: ReceiverRecord, targetId: number): void {
    this.db
      .query(
        `INSERT INTO receiver_targets (receiver_id, target_id)
         SELECT id, $targetId FROM receivers
         WHERE id = $receiverId AND label = $label AND created_at = $createdAt
         ON CONFLICT (receiver_id, target_id) DO UPDATE SET configured_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
      )
      .run({
        receiverId: receiver.id,
        label: receiver.label,
        createdAt: receiver.createdAt,
        targetId,
      });
  }

  listUnconfiguredForReceiver(receiverId: number): TargetRecord[] {
    return (
      this.db
        .query(
          `${SELECT_TARGET}
           WHERE enabled = 1
             AND NOT EXISTS (
               SELECT 1 FROM receiver_targets
               WHERE receiver_targets.receiver_id = $receiverId
                 AND receiver_targets.target_id = watch_targets.id
             )
           ORDER BY id`,
        )
        .all({ receiverId }) as RawTarget[]
    ).map(toRecord);
  }
}
