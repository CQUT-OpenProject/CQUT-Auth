import { createHash, randomBytes } from "node:crypto";

const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function base64Url(buffer: Buffer): string {
  return buffer.toString("base64url");
}

export function randomId(prefix: string, size = 18): string {
  return `${prefix}_${base64Url(randomBytes(size))}`;
}

export function sha256(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

export function sha256Base64Url(input: string): string {
  return base64Url(createHash("sha256").update(input).digest());
}

export function parseCookies(raw: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!raw) return cookies;
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    if (key === "__proto__" || key === "constructor") continue;
    try {
      cookies[key] = decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      // Ignore malformed cookie values and let callers treat the cookie as absent.
    }
  }
  return cookies;
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch]!);
}

export function parseScope(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(" ")
    .map((value) => value.trim())
    .filter(Boolean);
}

export function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

export function normalizeEmailFromAddress(value: string): string {
  const match = value.trim().match(/^(.*?)\s*<\s*([^<>\s]+)\s*>$/);
  if (!match) return value.trim();
  const name = match[1]?.trim();
  const email = match[2] ?? "";
  return name ? `${name} <${email}>` : email;
}

export function isValidEmailFromAddress(value: string): boolean {
  if (isValidEmail(value)) return true;
  const match = value.match(/^(.+) <([^<>\s]+)>$/);
  return Boolean(match && match[1]?.trim() && isValidEmail(match[2] ?? ""));
}
