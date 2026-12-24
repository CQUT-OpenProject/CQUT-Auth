import { randomBytes, scryptSync } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const getArg = (flag) => {
  const i = args.indexOf(flag);
  if (i === -1) return undefined;
  const v = args[i + 1];
  if (!v || v.startsWith("--")) throw new Error(`${flag} requires a value`);
  return v;
};
const normUrl = (v) =>
  v ? new URL(v).toString().replace(/\/$/, "") : undefined;
const token = (n) => randomBytes(n).toString("base64url");

const outputPath = getArg("--write");
const force = args.includes("--force");
const stdout = args.includes("--stdout");
const profile = getArg("--profile") ?? "production";
const demoBaseUrl = normUrl(getArg("--demo-base-url"));
const issuerOverride = normUrl(getArg("--issuer"));

const base = { OIDC_APP_PORT: "3003", OIDC_EMAIL_VERIFICATION_ENABLED: "true" };
const prod = {
  ...base,
  APP_ENV: "production",
  OIDC_ISSUER: "https://auth-cqut.xxx.com",
  OIDC_COOKIE_SECURE: "true",
  TRUST_PROXY_HOPS: "1",
  OIDC_AUTO_SEED_SIGNING_KEY: "false",
};
const profiles = {
  production: prod,
  "production-small": {
    ...prod,
    OIDC_SMALL_DEPLOYMENT: "true",
    REDIS_URL: "",
    OIDC_RATE_LIMIT_FAIL_CLOSED: "false",
  },
  local: {
    ...base,
    APP_ENV: "development",
    OIDC_ISSUER: "https://verify.local",
    OIDC_COOKIE_SECURE: "true",
    TRUST_PROXY_HOPS: "1",
    OIDC_AUTO_SEED_SIGNING_KEY: "true",
  },
  test: {
    ...base,
    APP_ENV: "test",
    OIDC_ISSUER: "http://127.0.0.1:3003",
    OIDC_COOKIE_SECURE: "false",
    TRUST_PROXY_HOPS: "0",
    OIDC_AUTO_SEED_SIGNING_KEY: "true",
  },
};
if (!Object.hasOwn(profiles, profile)) {
  throw new Error(
    "--profile must be one of: production, production-small, local, test",
  );
}

const demoSecret = token(24);
const replacements = {
  POSTGRES_PASSWORD: token(24),
  OIDC_KEY_ENCRYPTION_SECRET: token(32),
  OIDC_ARTIFACT_ENCRYPTION_SECRET: token(32),
  OIDC_COOKIE_KEYS: `${token(32)},${token(32)}`,
  OIDC_CSRF_SIGNING_SECRET: token(32),
  ...profiles[profile],
  ...(issuerOverride ? { OIDC_ISSUER: issuerOverride } : {}),
};

const rendered = readFileSync(resolve(root, "deploy/.env.example"), "utf8")
  .split(/\r?\n/)
  .map((line) => {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line);
    return m && replacements[m[1]] ? `${m[1]}=${replacements[m[1]]}` : line;
  })
  .join("\n");

function writeProtected(target, content, label) {
  if (existsSync(target) && !force) {
    throw new Error(
      `Refusing to overwrite existing file: ${target}. Re-run with --force if needed.`,
    );
  }
  writeFileSync(target, content, { encoding: "utf8" });
  process.stdout.write(
    `Initialized ${label}: ${target} (profile=${profile})\n`,
  );
}

if (stdout && !outputPath) {
  process.stdout.write(`${rendered}\n`);
} else {
  writeProtected(
    resolve(root, outputPath ?? "deploy/.env"),
    `${rendered}\n`,
    "deploy env file",
  );
}

if (!stdout) {
  const parsed = JSON.parse(
    readFileSync(resolve(root, "deploy/oidc-clients.json.example"), "utf8"),
  );
  if (!parsed || !Array.isArray(parsed.clients) || !parsed.clients.length) {
    throw new Error(
      "deploy/oidc-clients.json.example must contain at least one client template",
    );
  }
  const baseUrl =
    demoBaseUrl ??
    { test: "http://localhost:3002", local: "https://localhost:3002" }[
      profile
    ] ??
    "https://demo.xxx.com";
  const withSlash = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  const salt = randomBytes(16);
  const digest = scryptSync(demoSecret, salt, 32, {
    N: 16384,
    r: 8,
    p: 1,
    maxmem: 64 * 1024 * 1024,
  });
  const clientsJson = {
    clients: [
      {
        ...parsed.clients[0],
        clientId: "demo-site",
        clientSecretDigest: `scrypt$N=16384,r=8,p=1,keylen=32$${salt.toString("base64url")}$${digest.toString("base64url")}`,
        redirectUris: [new URL("/callback", withSlash).toString()],
        postLogoutRedirectUris: [
          new URL("/logout-complete", withSlash).toString(),
        ],
      },
    ],
  };
  writeProtected(
    resolve(root, "deploy/oidc-clients.json"),
    `${JSON.stringify(clientsJson, null, 2)}\n`,
    "OIDC clients file",
  );
  process.stdout.write(
    `Demo-site client secret (write down once): ${demoSecret}\n`,
  );
}
