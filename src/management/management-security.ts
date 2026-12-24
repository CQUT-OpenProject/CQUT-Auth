import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Request, Response } from "express";
import type { StaticConfig } from "../config.js";
import { base64Url, parseCookies, sha256 } from "../utils.js";

type CookieCfg = Pick<StaticConfig, "cookieSecure">;

const cookieName = (cfg: CookieCfg, suffix: "sid" | "csrf") =>
  `${cfg.cookieSecure ? "__Host-" : ""}cqut_manage_${suffix}`;

const cookieOpts = (cfg: CookieCfg, maxAgeSeconds?: number) => ({
  httpOnly: true,
  secure: cfg.cookieSecure,
  sameSite: "lax" as const,
  path: "/",
  ...(maxAgeSeconds !== undefined ? { maxAge: maxAgeSeconds * 1000 } : {}),
});

const readCookie = (req: Request, cfg: CookieCfg, suffix: "sid" | "csrf") =>
  parseCookies(req.get("cookie"))[cookieName(cfg, suffix)];

const signCsrf = (secret: string, payload: string) =>
  createHmac("sha256", secret).update(payload).digest();

export const managementSessionCookieName = (cfg: CookieCfg) =>
  cookieName(cfg, "sid");
export const readManagementSessionToken = (req: Request, cfg: CookieCfg) =>
  readCookie(req, cfg, "sid");
export const readManagementNonce = (req: Request, cfg: CookieCfg) =>
  readCookie(req, cfg, "csrf");
export const clearManagementSessionCookie = (res: Response, cfg: CookieCfg) =>
  res.clearCookie(cookieName(cfg, "sid"), cookieOpts(cfg));
export const clearManagementNonceCookie = (res: Response, cfg: CookieCfg) =>
  res.clearCookie(cookieName(cfg, "csrf"), cookieOpts(cfg));

export function setManagementSessionCookie(
  res: Response,
  cfg: Pick<StaticConfig, "cookieSecure" | "sessionTtlSeconds">,
  token: string,
) {
  res.cookie(
    cookieName(cfg, "sid"),
    token,
    cookieOpts(cfg, cfg.sessionTtlSeconds),
  );
}

export function rotateManagementNonceCookie(
  res: Response,
  cfg: Pick<StaticConfig, "cookieSecure" | "csrfTokenTtlSeconds">,
) {
  const nonce = base64Url(randomBytes(24));
  res.cookie(
    cookieName(cfg, "csrf"),
    nonce,
    cookieOpts(cfg, cfg.csrfTokenTtlSeconds),
  );
  return nonce;
}

export const ensureManagementNonce = (
  req: Request,
  res: Response,
  cfg: Pick<StaticConfig, "cookieSecure" | "csrfTokenTtlSeconds">,
) => readManagementNonce(req, cfg) ?? rotateManagementNonceCookie(res, cfg);

export function issueManagementCsrf(
  cfg: Pick<StaticConfig, "csrfSigningSecret" | "csrfTokenTtlSeconds">,
  binding: string,
  now = Math.floor(Date.now() / 1000),
) {
  const payload = `${now + cfg.csrfTokenTtlSeconds}.${sha256(binding)}`;
  return `${payload}.${base64Url(signCsrf(cfg.csrfSigningSecret, payload))}`;
}

export function validateManagementCsrf(
  req: Request,
  cfg: Pick<StaticConfig, "appEnv" | "csrfSigningSecret" | "issuer">,
  binding: string,
  now = Math.floor(Date.now() / 1000),
) {
  const origin = req.get("origin");
  const isDevOrigin =
    (cfg.appEnv === "development" || cfg.appEnv === "test") &&
    (origin === "http://localhost:5173" || origin === "http://127.0.0.1:5173");
  if (origin && origin !== new URL(cfg.issuer).origin && !isDevOrigin)
    return false;
  const parts = req.get("x-csrf-token")?.split(".");
  if (parts?.length !== 3) return false;
  const [expiresRaw, bindingHash, sig] = parts;
  const expires = Number(expiresRaw);
  if (
    !Number.isInteger(expires) ||
    expires < now ||
    bindingHash !== sha256(binding)
  )
    return false;
  const expected = signCsrf(
    cfg.csrfSigningSecret,
    `${expiresRaw}.${bindingHash}`,
  );
  try {
    const actual = Buffer.from(sig ?? "", "base64url");
    return (
      expected.length === actual.length && timingSafeEqual(expected, actual)
    );
  } catch {
    return false;
  }
}
