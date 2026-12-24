import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scrypt,
  timingSafeEqual,
} from "node:crypto";
import { base64Url, sha256 } from "./utils.js";

const SCRYPT_DEFAULTS = {
  N: 16384,
  r: 8,
  p: 1,
  keyLength: 32,
  saltLength: 16,
} as const;
const PARAMS_SERIALIZED = `N=${SCRYPT_DEFAULTS.N},r=${SCRYPT_DEFAULTS.r},p=${SCRYPT_DEFAULTS.p},keylen=${SCRYPT_DEFAULTS.keyLength}`;
const MAX_MEM = 64 * 1024 * 1024;
const CACHE_TTL_MS = 30_000;
const CACHE_MAX = 1024;

type ScryptParams = { N: number; r: number; p: number; keyLength: number };
const derivedKeyCache = new Map<string, { key: Buffer; expiresAt: number }>();

export const __cryptoTestHooks = {
  clearDerivedKeyCache: () => derivedKeyCache.clear(),
  derivedKeyCacheKeys: () => [...derivedKeyCache.keys()],
};

const posInt = (v: string | undefined) => {
  const n = Number(v ?? "");
  return Number.isInteger(n) && n > 0 ? n : undefined;
};

function parseScryptParams(encoded: string): ScryptParams | null {
  const pairs = new Map<string, string>();
  for (const entry of encoded.split(",")) {
    const eq = entry.indexOf("=");
    if (eq <= 0) return null;
    pairs.set(entry.slice(0, eq), entry.slice(eq + 1));
  }
  const [N, r, p, keyLength] = ["N", "r", "p", "keylen"].map((k) =>
    posInt(pairs.get(k)),
  );
  return N && r && p && keyLength ? { N, r, p, keyLength } : null;
}

function parseScryptDigest(encodedDigest: string) {
  const parts = encodedDigest.split("$");
  if (parts.length !== 4 || parts[0] !== "scrypt") return null;
  const params = parseScryptParams(parts[1] ?? "");
  if (!params) return null;
  try {
    const salt = Buffer.from(parts[2] ?? "", "base64url");
    const digest = Buffer.from(parts[3] ?? "", "base64url");
    return salt.length > 0 && digest.length === params.keyLength
      ? { params, salt, digest }
      : null;
  } catch {
    return null;
  }
}

async function deriveScryptKey(
  secret: string,
  salt: Buffer,
  params: ScryptParams,
  cache = true,
): Promise<Buffer> {
  const now = Date.now();
  const cacheKey = cache
    ? `${params.N}:${params.r}:${params.p}:${params.keyLength}:${base64Url(salt)}:${sha256(secret)}`
    : undefined;
  if (cacheKey) {
    const cached = derivedKeyCache.get(cacheKey);
    if (cached && cached.expiresAt > now) return cached.key;
    if (cached) derivedKeyCache.delete(cacheKey);
  }
  const key = await new Promise<Buffer>((resolve, reject) =>
    scrypt(
      secret,
      salt,
      params.keyLength,
      { N: params.N, r: params.r, p: params.p, maxmem: MAX_MEM },
      (err, d) => (err ? reject(err) : resolve(d)),
    ),
  );
  if (cacheKey) {
    derivedKeyCache.set(cacheKey, { key, expiresAt: now + CACHE_TTL_MS });
    if (derivedKeyCache.size > CACHE_MAX) {
      for (const [k, entry] of derivedKeyCache)
        if (entry.expiresAt <= now) derivedKeyCache.delete(k);
      while (derivedKeyCache.size > CACHE_MAX) {
        const oldest = derivedKeyCache.keys().next();
        if (oldest.done) break;
        derivedKeyCache.delete(oldest.value);
      }
    }
  }
  return key;
}

function parseEncryptedPayload(ciphertext: string) {
  const parts = ciphertext.split("$");
  if (parts.length !== 5) throw new Error("invalid ciphertext format");
  if (parts[0] !== "v2" || parts[1] !== "scrypt")
    throw new Error("unsupported ciphertext version");
  const params = parseScryptParams(parts[2] ?? "");
  if (!params) throw new Error("invalid ciphertext params");
  if (
    params.N !== SCRYPT_DEFAULTS.N ||
    params.r !== SCRYPT_DEFAULTS.r ||
    params.p !== SCRYPT_DEFAULTS.p ||
    params.keyLength !== SCRYPT_DEFAULTS.keyLength
  ) {
    throw new Error("unsupported ciphertext params");
  }
  const salt = Buffer.from(parts[3] ?? "", "base64url");
  const encrypted = Buffer.from(parts[4] ?? "", "base64url");
  if (salt.length !== SCRYPT_DEFAULTS.saltLength || encrypted.length <= 28)
    throw new Error("invalid ciphertext payload");
  return { params, salt, encrypted };
}

export async function createClientSecretDigest(
  secret: string,
): Promise<string> {
  const salt = randomBytes(SCRYPT_DEFAULTS.saltLength);
  const digest = await deriveScryptKey(secret, salt, SCRYPT_DEFAULTS, false);
  return `scrypt$${PARAMS_SERIALIZED}$${base64Url(salt)}$${base64Url(digest)}`;
}

export async function verifyClientSecretDigest(
  secret: string,
  encodedDigest: string,
): Promise<boolean> {
  const parsed = parseScryptDigest(encodedDigest);
  if (!parsed) return false;
  try {
    const computed = await deriveScryptKey(
      secret,
      parsed.salt,
      parsed.params,
      false,
    );
    return (
      computed.length === parsed.digest.length &&
      timingSafeEqual(computed, parsed.digest)
    );
  } catch {
    return false;
  }
}

export async function encryptJson(
  secret: string,
  payload: object,
): Promise<string> {
  const salt = randomBytes(SCRYPT_DEFAULTS.saltLength);
  const iv = randomBytes(12);
  const cipher = createCipheriv(
    "aes-256-gcm",
    await deriveScryptKey(secret, salt, SCRYPT_DEFAULTS),
    iv,
  );
  const body = Buffer.concat([
    cipher.update(Buffer.from(JSON.stringify(payload), "utf8")),
    cipher.final(),
  ]);
  return `v2$scrypt$${PARAMS_SERIALIZED}$${base64Url(salt)}$${base64Url(Buffer.concat([iv, cipher.getAuthTag(), body]))}`;
}

export async function decryptJson<T>(
  secret: string,
  ciphertext: string,
): Promise<T> {
  const { params, salt, encrypted } = parseEncryptedPayload(ciphertext);
  const decipher = createDecipheriv(
    "aes-256-gcm",
    await deriveScryptKey(secret, salt, params),
    encrypted.subarray(0, 12),
  );
  decipher.setAuthTag(encrypted.subarray(12, 28));
  return JSON.parse(
    Buffer.concat([
      decipher.update(encrypted.subarray(28)),
      decipher.final(),
    ]).toString("utf8"),
  ) as T;
}
