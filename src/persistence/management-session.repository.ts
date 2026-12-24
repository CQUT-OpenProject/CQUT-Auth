import type { Pool } from "pg";
import type { ManagementSessionRecord } from "./contracts.js";
import { toIso } from "./pg-helpers.js";

export class ManagementSessionRepositoryImpl {
  private readonly sessions = new Map<string, ManagementSessionRecord>();

  constructor(private readonly poolProvider: () => Pool | undefined) {}

  async createManagementSession(s: ManagementSessionRecord): Promise<void> {
    const pool = this.poolProvider();
    if (!pool) {
      this.sessions.set(s.tokenHash, s);
      return;
    }
    await pool.query(
      "insert into management_sessions (token_hash, subject_id, created_at, last_seen_at, expires_at) values ($1,$2,$3::timestamptz,$4::timestamptz,$5::timestamptz)",
      [s.tokenHash, s.subjectId, s.createdAt, s.lastSeenAt, s.expiresAt],
    );
  }

  async findManagementSession(
    tokenHash: string,
  ): Promise<ManagementSessionRecord | null> {
    const pool = this.poolProvider();
    if (!pool) return this.sessions.get(tokenHash) ?? null;
    const r = (
      await pool.query(
        "select * from management_sessions where token_hash = $1 limit 1",
        [tokenHash],
      )
    ).rows[0];
    return r
      ? {
          tokenHash: r.token_hash,
          subjectId: r.subject_id,
          createdAt: toIso(r.created_at),
          lastSeenAt: toIso(r.last_seen_at),
          expiresAt: toIso(r.expires_at),
        }
      : null;
  }

  async touchManagementSession(
    tokenHash: string,
    lastSeenAt: string,
  ): Promise<void> {
    const pool = this.poolProvider();
    if (!pool) {
      const cur = this.sessions.get(tokenHash);
      if (cur) this.sessions.set(tokenHash, { ...cur, lastSeenAt });
      return;
    }
    await pool.query(
      "update management_sessions set last_seen_at = $2::timestamptz where token_hash = $1",
      [tokenHash, lastSeenAt],
    );
  }

  async deleteManagementSession(tokenHash: string): Promise<void> {
    const pool = this.poolProvider();
    if (!pool) {
      this.sessions.delete(tokenHash);
      return;
    }
    await pool.query("delete from management_sessions where token_hash = $1", [
      tokenHash,
    ]);
  }

  async deleteManagementSessionsBySubjectId(subjectId: string): Promise<void> {
    const pool = this.poolProvider();
    if (!pool) {
      for (const [k, s] of this.sessions)
        if (s.subjectId === subjectId) this.sessions.delete(k);
      return;
    }
    await pool.query("delete from management_sessions where subject_id = $1", [
      subjectId,
    ]);
  }

  async deleteExpiredManagementSessions(
    now: string,
    limit = 1000,
  ): Promise<number> {
    const pool = this.poolProvider();
    if (!pool) {
      let deleted = 0;
      for (const [k, s] of this.sessions) {
        if (s.expiresAt <= now) {
          this.sessions.delete(k);
          if (++deleted >= limit) break;
        }
      }
      return deleted;
    }
    const res = await pool.query(
      `with expired as (select token_hash from management_sessions where expires_at <= $1::timestamptz
         order by expires_at, token_hash limit $2 for update skip locked)
       delete from management_sessions s using expired where s.token_hash = expired.token_hash`,
      [now, limit],
    );
    return res.rowCount ?? 0;
  }
}
