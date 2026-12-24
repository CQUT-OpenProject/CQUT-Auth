import type { Pool } from "pg";
import type {
  AppSettingAuditRecord,
  AppSettingMutationResult,
  AppSettingRecord,
  SaveAppSettingInput,
} from "./contracts.js";
import { toIso, withTransaction } from "./pg-helpers.js";

export class AppSettingsRepositoryImpl {
  private readonly settings = new Map<string, AppSettingRecord>();
  private readonly audits: AppSettingAuditRecord[] = [];
  private nextAuditId = 1;

  constructor(private readonly poolProvider: () => Pool | undefined) {}

  async getAppSetting(key: string): Promise<AppSettingRecord | null> {
    const pool = this.poolProvider();
    if (!pool) return this.settings.get(key) ?? null;
    const row = (
      await pool.query("select * from app_settings where key = $1 limit 1", [
        key,
      ])
    ).rows[0];
    return row ? mapSettingRow(row) : null;
  }

  async saveAppSetting(
    input: SaveAppSettingInput,
  ): Promise<AppSettingMutationResult> {
    const pool = this.poolProvider();
    if (!pool) {
      const existing = this.settings.get(input.key);
      if ((existing?.version ?? 0) !== input.expectedVersion)
        return { status: "version_conflict" };
      const record: AppSettingRecord = {
        key: input.key,
        valueCiphertext: input.valueCiphertext,
        version: input.expectedVersion + 1,
        createdAt: existing?.createdAt ?? input.updatedAt,
        updatedAt: input.updatedAt,
      };
      this.settings.set(input.key, record);
      this.audits.push({
        id: this.nextAuditId++,
        settingKey: input.key,
        ...input.audit,
        previousVersion: input.expectedVersion,
        newVersion: record.version,
      });
      return { status: "updated", record };
    }
    return withTransaction(pool, async (conn, rollback) => {
      const res =
        input.expectedVersion === 0
          ? await conn.query(
              `insert into app_settings (key, value_ciphertext, version, updated_at)
               values ($1, $2, 1, $3::timestamptz) on conflict (key) do nothing returning *`,
              [input.key, input.valueCiphertext, input.updatedAt],
            )
          : await conn.query(
              `update app_settings set value_ciphertext = $2, version = version + 1, updated_at = $3::timestamptz
               where key = $1 and version = $4 returning *`,
              [
                input.key,
                input.valueCiphertext,
                input.updatedAt,
                input.expectedVersion,
              ],
            );
      if (!res.rows[0]) {
        await rollback();
        return { status: "version_conflict" };
      }
      const record = mapSettingRow(res.rows[0]);
      const a = input.audit;
      await conn.query(
        `insert into app_settings_audit_logs
           (setting_key, actor_subject_id, action, changed_fields, previous_values, new_values,
            secrets_replaced, previous_version, new_version, source_ip, created_at)
         values ($1,$2,$3,$4::jsonb,$5::jsonb,$6::jsonb,$7::jsonb,$8,$9,$10,$11::timestamptz)`,
        [
          input.key,
          a.actorSubjectId,
          a.action,
          JSON.stringify(a.changedFields),
          JSON.stringify(a.previousValues),
          JSON.stringify(a.newValues),
          JSON.stringify(a.secretsReplaced),
          input.expectedVersion,
          record.version,
          a.sourceIp ?? null,
          a.createdAt,
        ],
      );
      return { status: "updated", record };
    });
  }

  async listAppSettingAuditLogs(
    key: string,
    limit: number,
  ): Promise<AppSettingAuditRecord[]> {
    const pool = this.poolProvider();
    if (!pool)
      return this.audits
        .filter((a) => a.settingKey === key)
        .slice(-limit)
        .reverse();
    const res = await pool.query(
      "select * from app_settings_audit_logs where setting_key = $1 order by id desc limit $2",
      [key, limit],
    );
    return res.rows.map(mapAuditRow);
  }
}

const mapSettingRow = (row: Record<string, unknown>): AppSettingRecord => ({
  key: String(row["key"]),
  valueCiphertext: String(row["value_ciphertext"]),
  version: Number(row["version"]),
  createdAt: toIso(row["created_at"]),
  updatedAt: toIso(row["updated_at"]),
});

const mapAuditRow = (row: Record<string, unknown>): AppSettingAuditRecord => ({
  id: Number(row["id"]),
  settingKey: String(row["setting_key"]),
  actorSubjectId:
    row["actor_subject_id"] === null ? null : String(row["actor_subject_id"]),
  action: row["action"] as AppSettingAuditRecord["action"],
  changedFields: row["changed_fields"] as string[],
  previousValues: row["previous_values"] as Record<string, unknown>,
  newValues: row["new_values"] as Record<string, unknown>,
  secretsReplaced: row["secrets_replaced"] as Record<string, boolean>,
  previousVersion: Number(row["previous_version"]),
  newVersion: Number(row["new_version"]),
  ...(row["source_ip"] === null ? {} : { sourceIp: String(row["source_ip"]) }),
  createdAt: toIso(row["created_at"]),
});
