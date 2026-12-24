import { ClientManagementError } from "./management-error.js";

function invalid(message: string, field?: string): never {
  throw new ClientManagementError(400, "invalid_request", message, field);
}

export function requireObject(
  raw: unknown,
  field?: string,
): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    invalid(`${field ?? "request body"} must be an object`, field);
  }
  return raw as Record<string, unknown>;
}

export function assertAllowedKeys(raw: unknown, allowed: readonly string[]) {
  const body = requireObject(raw);
  const allowedKeys = new Set(allowed);
  const unexpected = Object.keys(body).find((key) => !allowedKeys.has(key));
  if (unexpected)
    invalid(`unsupported request field: ${unexpected}`, unexpected);
  return body;
}

export function parsePositiveVersion(value: unknown, field: string) {
  if (!Number.isInteger(value) || Number(value) <= 0) {
    invalid(`${field} must be a positive integer`, field);
  }
  return Number(value);
}

export function parseText(
  value: unknown,
  field: string,
  min: number,
  max: number,
) {
  if (typeof value !== "string") invalid(`${field} must be a string`, field);
  const normalized = value.trim();
  if (normalized.length < min || normalized.length > max) {
    invalid(`${field} must contain ${min}-${max} characters`, field);
  }
  return normalized;
}
