import type { Request, Response } from "express";
import type { StaticConfig } from "../config.js";
import { RetryableProviderError } from "../identity/errors.js";
import type {
  AuthenticatedPrincipal,
  InteractiveAuthenticatorService,
} from "../identity/index.js";
import { hasSafeCredentialLengths } from "../identity/types.js";
import {
  consumeRateLimitChecks,
  loginRateLimitKeys,
  RateLimitService,
  RateLimitUnavailableError,
  resetRateLimitKeys,
} from "../persistence/rate-limit.service.js";
import { resolveTrustedExpressRequestIp } from "../request-ip.js";
import {
  writeRateLimited,
  writeServiceUnavailable,
} from "./management-shared.js";

export type InteractiveLoginOutcome =
  | { status: "ok"; principal: AuthenticatedPrincipal }
  | {
      status:
        | "invalid_length"
        | "upstream_unavailable"
        | "unavailable"
        | "invalid_credentials";
    }
  | {
      status: "attempt_rate_limited" | "failure_rate_limited";
      retryAfterSeconds: number;
    };

const formatError = (e: unknown) =>
  e instanceof Error ? `${e.name}: ${e.message}` : "unknown error";

export async function executeInteractiveLogin(deps: {
  config: StaticConfig;
  rateLimitService: RateLimitService;
  interactiveAuthenticator: InteractiveAuthenticatorService;
  request: Request;
  logLabel: "management" | "agent" | "interactive";
  emptyAccountKey?: string;
}): Promise<InteractiveLoginOutcome> {
  const {
    config,
    rateLimitService,
    interactiveAuthenticator,
    request,
    logLabel,
    emptyAccountKey = "",
  } = deps;
  const account =
    typeof request.body?.account === "string"
      ? request.body.account.trim().toLowerCase()
      : "";
  const password =
    typeof request.body?.password === "string" ? request.body.password : "";
  if (!hasSafeCredentialLengths(account, password))
    return { status: "invalid_length" };

  const ip = resolveTrustedExpressRequestIp(config, request);
  const keyAccount = account || emptyAccountKey;
  const consumeStage = (stage: "attempt" | "failure") => {
    const [max, windowSeconds] =
      stage === "attempt"
        ? [config.loginRateLimitMax, config.loginRateLimitWindowSeconds]
        : [config.loginFailureLimit, config.loginFailureWindowSeconds];
    return consumeRateLimitChecks(
      rateLimitService,
      loginRateLimitKeys(stage, keyAccount, ip).map((key) => ({
        key,
        max,
        windowSeconds,
      })),
    ).then(({ decision }) => decision);
  };
  const resetAttempts = () =>
    resetRateLimitKeys(
      rateLimitService,
      loginRateLimitKeys("attempt", keyAccount, ip),
    );

  let attempt;
  try {
    attempt = await consumeStage("attempt");
  } catch (error) {
    if (error instanceof RateLimitUnavailableError)
      return { status: "unavailable" };
    throw error;
  }
  if (attempt)
    return {
      status: "attempt_rate_limited",
      retryAfterSeconds: attempt.retryAfterSeconds,
    };

  try {
    const principal = await interactiveAuthenticator.authenticate({
      provider: config.authProvider,
      account,
      password,
    });
    await resetRateLimitKeys(
      rateLimitService,
      loginRateLimitKeys("failure", keyAccount, ip).filter(
        (k) => !k.includes(":ip:"),
      ),
    );
    return { status: "ok", principal };
  } catch (error) {
    if (error instanceof RetryableProviderError) {
      console.error(
        `[oidc-op] ${logLabel} sign-in upstream unavailable`,
        formatError(error),
      );
      await resetAttempts();
      return { status: "upstream_unavailable" };
    }
    let failure;
    try {
      failure = await consumeStage("failure");
    } catch (consumeError) {
      if (consumeError instanceof RateLimitUnavailableError) {
        await resetAttempts();
        return { status: "unavailable" };
      }
      throw consumeError;
    }
    if (failure)
      return {
        status: "failure_rate_limited",
        retryAfterSeconds: failure.retryAfterSeconds,
      };
    console.error(`[oidc-op] ${logLabel} sign-in failed`, formatError(error));
    return { status: "invalid_credentials" };
  }
}

export async function performInteractiveLogin(
  deps: {
    config: StaticConfig;
    rateLimitService: RateLimitService;
    interactiveAuthenticator: InteractiveAuthenticatorService;
    request: Request;
    response: Response;
    logLabel: "management" | "agent";
  },
  onSuccess: (principal: AuthenticatedPrincipal) => Promise<void>,
): Promise<void> {
  const result = await executeInteractiveLogin(deps);
  const { response: res } = deps;
  if (result.status === "ok") return onSuccess(result.principal);
  if (result.status === "invalid_length") {
    res.status(400).json({
      error: "invalid_request",
      error_description: "invalid credential length",
    });
  } else if (
    result.status === "attempt_rate_limited" ||
    result.status === "failure_rate_limited"
  ) {
    writeRateLimited(
      res,
      result,
      result.status === "attempt_rate_limited"
        ? "login attempts exceeded"
        : "login failures exceeded",
    );
  } else if (
    result.status === "upstream_unavailable" ||
    result.status === "unavailable"
  ) {
    writeServiceUnavailable(res);
  } else {
    res.status(401).json({
      error: "access_denied",
      error_description: "invalid account or password",
    });
  }
}
