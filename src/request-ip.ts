import type { IncomingHttpHeaders } from "node:http";
import type { Request } from "express";
import type { StaticConfig } from "./config.js";

type HeaderValue = string | string[] | undefined;
type TrustedIpConfig = Pick<
  StaticConfig,
  "trustProxyHops" | "trustedProxyCidrs"
>;
type TrustedRequestIpInput = {
  headers: IncomingHttpHeaders | Record<string, HeaderValue> | undefined;
  remoteAddress: string | undefined;
};
type ParsedIpAddress =
  | { family: 4; value: number }
  | { family: 6; value: bigint };
type ParsedCidr = ParsedIpAddress & { prefixLength: number };

const normalizeIp = (value: string | undefined) =>
  typeof value === "string" ? value.trim() || undefined : undefined;

function parseForwardedFor(header: HeaderValue): string[] {
  return (Array.isArray(header) ? header : [header])
    .flatMap((value) => (typeof value === "string" ? value.split(",") : []))
    .map(normalizeIp)
    .filter((value): value is string => Boolean(value));
}

function parseIpAddress(
  value: string | undefined,
): ParsedIpAddress | undefined {
  const normalized = normalizeIp(value)?.replace(/^\[|\]$/g, "");
  if (!normalized) return undefined;

  const ipv4 =
    normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i)?.[1] ?? normalized;
  const ipv4Parts = ipv4.split(".");
  if (ipv4Parts.length === 4) {
    const octets = ipv4Parts.map(Number);
    if (octets.every((o) => Number.isInteger(o) && o >= 0 && o <= 255)) {
      return {
        family: 4,
        value: octets.reduce((acc, o) => (acc << 8) | o, 0) >>> 0,
      };
    }
  }

  const withoutZone = normalized.split("%")[0] ?? normalized;
  const sections = withoutZone.split("::");
  if (sections.length > 2) return undefined;
  const head = sections[0] ? sections[0].split(":") : [];
  const tail = sections[1] ? sections[1].split(":") : [];
  if (head.some((p) => !p) || tail.some((p) => !p)) return undefined;
  const missing = sections.length === 2 ? 8 - head.length - tail.length : 0;
  if (missing < 0 || (sections.length === 1 && head.length !== 8))
    return undefined;

  const parts = [...head, ...Array<string>(missing).fill("0"), ...tail];
  if (parts.length !== 8) return undefined;
  let parsed = 0n;
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/i.test(part)) return undefined;
    parsed = (parsed << 16n) + BigInt(parseInt(part, 16));
  }
  return { family: 6, value: parsed };
}

function parseCidr(value: string): ParsedCidr | undefined {
  const [ip, prefixRaw] = value.split("/");
  const parsed = parseIpAddress(ip);
  if (!parsed || prefixRaw === undefined) return undefined;
  const prefixLength = Number(prefixRaw);
  const maxPrefix = parsed.family === 4 ? 32 : 128;
  if (
    !Number.isInteger(prefixLength) ||
    prefixLength < 0 ||
    prefixLength > maxPrefix
  ) {
    return undefined;
  }
  return { ...parsed, prefixLength };
}

function ipInCidr(ip: ParsedIpAddress, cidr: ParsedCidr): boolean {
  if (ip.family !== cidr.family) return false;
  if (ip.family === 4 && cidr.family === 4) {
    const mask =
      cidr.prefixLength === 0
        ? 0
        : (0xffffffff << (32 - cidr.prefixLength)) >>> 0;
    return (ip.value & mask) === (cidr.value & mask);
  }
  const shift = BigInt(128 - cidr.prefixLength);
  return (
    (ip.value as bigint) >> shift ===
    (cidr as ParsedCidr & { family: 6 }).value >> shift
  );
}

function formatIpAddress(parsed: ParsedIpAddress): string {
  if (parsed.family === 4) {
    const v = parsed.value;
    return `${(v >>> 24) & 255}.${(v >>> 16) & 255}.${(v >>> 8) & 255}.${v & 255}`;
  }
  let value = parsed.value;
  const groups: string[] = [];
  for (let i = 0; i < 8; i += 1) {
    groups.unshift((value & 0xffffn).toString(16));
    value >>= 16n;
  }
  return groups.join(":");
}

function isTrustedProxy(parsedRemote: ParsedIpAddress, cidrs: string[]) {
  return cidrs.some((cidr) => {
    const parsedCidr = parseCidr(cidr);
    return Boolean(parsedCidr && ipInCidr(parsedRemote, parsedCidr));
  });
}

export function resolveTrustedRequestIp(
  config: TrustedIpConfig,
  input: TrustedRequestIpInput,
): string {
  const remoteAddress = normalizeIp(input.remoteAddress) ?? "unknown";
  const parsedRemote = parseIpAddress(remoteAddress);
  const fallback = parsedRemote ? formatIpAddress(parsedRemote) : remoteAddress;
  if (
    config.trustProxyHops <= 0 ||
    !parsedRemote ||
    !isTrustedProxy(parsedRemote, config.trustedProxyCidrs)
  ) {
    return fallback;
  }
  const forwardedFor = parseForwardedFor(input.headers?.["x-forwarded-for"]);
  if (forwardedFor.length < config.trustProxyHops) return fallback;
  const parsedClient = parseIpAddress(
    forwardedFor[forwardedFor.length - config.trustProxyHops] ?? remoteAddress,
  );
  return parsedClient ? formatIpAddress(parsedClient) : fallback;
}

export function resolveTrustedExpressRequestIp(
  config: TrustedIpConfig,
  request: Pick<Request, "headers" | "socket">,
): string {
  return resolveTrustedRequestIp(config, {
    headers: request.headers,
    remoteAddress: request.socket.remoteAddress,
  });
}

export function resolveTrustedKoaRequestIp(
  config: TrustedIpConfig,
  ctx: {
    req?: {
      headers?: IncomingHttpHeaders;
      socket?: { remoteAddress?: string | undefined };
    };
  },
): string {
  return resolveTrustedRequestIp(config, {
    headers: ctx.req?.headers,
    remoteAddress: ctx.req?.socket?.remoteAddress,
  });
}
