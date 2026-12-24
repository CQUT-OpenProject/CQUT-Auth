import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
} from "node:crypto";

const PREFIX = "v1";
const AAD = Buffer.from("cqut-auth:oidc-artifact-payload:v2", "utf8");

export class ArtifactPayloadCipherServiceImpl {
  private readonly key: Buffer;

  constructor(private readonly secret: string) {
    this.key = Buffer.from(
      hkdfSync(
        "sha256",
        Buffer.from(secret, "utf8"),
        Buffer.from("cqut-auth:artifact-encryption", "utf8"),
        AAD,
        32,
      ),
    );
  }

  async encryptPayload(payload: Record<string, unknown>) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(AAD);
    const out = Buffer.concat([
      cipher.update(JSON.stringify(payload), "utf8"),
      cipher.final(),
    ]);
    return [
      PREFIX,
      iv.toString("base64url"),
      cipher.getAuthTag().toString("base64url"),
      out.toString("base64url"),
    ].join(".");
  }

  async decryptPayload(ciphertext: string) {
    const [ver, iv, tag, body] = ciphertext.split(".");
    if (ver !== PREFIX || !iv || !tag || !body)
      throw new Error("invalid artifact ciphertext format");
    const decipher = createDecipheriv(
      "aes-256-gcm",
      this.key,
      Buffer.from(iv, "base64url"),
    );
    decipher.setAAD(AAD);
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    const payload: unknown = JSON.parse(
      Buffer.concat([
        decipher.update(Buffer.from(body, "base64url")),
        decipher.final(),
      ]).toString("utf8"),
    );
    if (!payload || typeof payload !== "object" || Array.isArray(payload))
      throw new Error("invalid artifact payload");
    return payload as Record<string, unknown>;
  }

  hashLookupValue(value: string) {
    return createHmac("sha256", this.secret).update(value).digest("hex");
  }
}
