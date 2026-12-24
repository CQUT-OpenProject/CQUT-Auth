import type { Request } from "express";
import type { StaticConfig } from "../config.js";
import { ManagementSessionService } from "../management/management-session.service.js";
import { resolveTrustedExpressRequestIp } from "../request-ip.js";

export async function authenticateAgentRequest(
  request: Request,
  config: StaticConfig,
  sessions: ManagementSessionService,
  adminIds: Set<string>,
) {
  const token = /^Bearer\s+(\S+)$/i.exec(
    request.get("authorization") ?? "",
  )?.[1];
  if (!token) return null;
  const principal = await sessions.authenticate(token);
  if (!principal) return null;
  return {
    token,
    principal,
    actor: {
      subjectId: principal.subjectId,
      isAdmin: adminIds.has(principal.subjectId),
      sourceIp: resolveTrustedExpressRequestIp(config, request),
    },
  };
}
