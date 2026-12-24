import type { Pool } from "pg";
import { decryptJson, encryptJson } from "../crypto.js";
import type { OidcSigningKeyRecord } from "./contracts.js";
import { toIso, toOptionalIso } from "./pg-helpers.js";

export class SigningKeyRepositoryImpl {
  private readonly signingKeys = new Map<string, OidcSigningKeyRecord>();

  constructor(
    private readonly poolProvider: () => Pool | undefined,
    private readonly keyEncryptionSecret: string,
  ) {}

  encryptPrivateJwk(jwk: JsonWebKey) {
    return encryptJson(this.keyEncryptionSecret, jwk);
  }

  async upsertSigningKey(
    key: OidcSigningKeyRecord,
  ): Promise<OidcSigningKeyRecord> {
    const pool = this.poolProvider();
    if (!pool) {
      this.signingKeys.set(key.kid, key);
      return key;
    }
    await pool.query(
      `insert into oidc_signing_keys (kid, alg, use, public_jwk, private_jwk_ciphertext, status, created_at, activated_at, retired_at)
       values ($1,$2,$3,$4::jsonb,$5,$6,$7::timestamptz,$8::timestamptz,$9::timestamptz)
       on conflict (kid) do update set alg=excluded.alg, use=excluded.use, public_jwk=excluded.public_jwk,
         private_jwk_ciphertext=excluded.private_jwk_ciphertext, status=excluded.status,
         activated_at=excluded.activated_at, retired_at=excluded.retired_at`,
      [
        key.kid,
        key.alg,
        key.use,
        JSON.stringify(key.publicJwk),
        key.privateJwkCiphertext,
        key.status,
        key.createdAt,
        key.activatedAt ?? null,
        key.retiredAt ?? null,
      ],
    );
    return key;
  }

  async listSigningKeys(
    statuses: Array<OidcSigningKeyRecord["status"]> = ["active", "retiring"],
  ): Promise<OidcSigningKeyRecord[]> {
    const pool = this.poolProvider();
    if (!pool) {
      return [...this.signingKeys.values()]
        .filter((i) => statuses.includes(i.status))
        .sort(
          (a, b) =>
            a.status.localeCompare(b.status) ||
            b.createdAt.localeCompare(a.createdAt),
        );
    }
    const res = await pool.query(
      "select * from oidc_signing_keys where status = any($1::text[]) order by case when status = 'active' then 0 else 1 end, created_at desc",
      [statuses],
    );
    return res.rows.map((r: Record<string, unknown>) => ({
      kid: String(r["kid"]),
      alg: String(r["alg"]),
      use: String(r["use"]),
      publicJwk: r["public_jwk"] as JsonWebKey,
      privateJwkCiphertext: String(r["private_jwk_ciphertext"]),
      status: r["status"] as OidcSigningKeyRecord["status"],
      createdAt: toIso(r["created_at"]),
      activatedAt: toOptionalIso(r["activated_at"]),
      retiredAt: toOptionalIso(r["retired_at"]),
    }));
  }

  async loadPrivateSigningJwks(
    statuses: Array<OidcSigningKeyRecord["status"]> = ["active", "retiring"],
  ): Promise<Array<JsonWebKey & { kid: string; alg: string; use: string }>> {
    const keys = await this.listSigningKeys(statuses);
    return Promise.all(
      keys.map(async (k) => ({
        ...(await decryptJson<JsonWebKey>(
          this.keyEncryptionSecret,
          k.privateJwkCiphertext,
        )),
        use: k.use,
        alg: k.alg,
        kid: k.kid,
      })),
    );
  }
}
