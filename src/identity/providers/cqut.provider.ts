import {
  CasClient,
  CasError,
  defaultFetcher,
  type CasErrorKind,
} from "@cqut-openproject/cas-sdk";
import type {
  CampusVerifierProvider,
  VerificationIdentity,
  VerifyCredentialsInput,
} from "../types.js";
import { IdentityCoreError, RetryableProviderError } from "../errors.js";

type CqutProviderOptions = {
  schoolCode: string;
  providerTimeoutMs: number;
  providerTotalTimeoutMs: number;
  uisBaseUrl: string;
  casApplicationCode: string;
  casServiceUrl: string;
};

const RETRYABLE_MSGS: Partial<Record<CasErrorKind, string>> = {
  PROTOCOL_ERROR: "campus cas service ticket was not issued",
  UPSTREAM_ERROR: "campus cas service is unavailable",
  NETWORK_ERROR: "campus cas verification failed",
  TIMEOUT: "campus cas verification failed",
  ABORTED: "campus cas verification failed",
  VALIDATION_FAILED: "campus cas verification failed",
};

export class CqutCampusVerifierProvider implements CampusVerifierProvider {
  readonly name = "cqut";
  constructor(private readonly opts: CqutProviderOptions) {}

  async verifyCredentials(
    input: VerifyCredentialsInput,
  ): Promise<VerificationIdentity> {
    const abort = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      abort.abort(new Error("campus verification exceeded total timeout"));
    }, this.opts.providerTotalTimeoutMs);

    try {
      const cas = new CasClient({
        uisBaseUrl: this.opts.uisBaseUrl,
        applicationCode: this.opts.casApplicationCode,
        fetcher: (req) => {
          if (this.opts.providerTimeoutMs === 0) return defaultFetcher(req);
          const perReq = AbortSignal.timeout(this.opts.providerTimeoutMs);
          return defaultFetcher({
            ...req,
            signal: req.signal ? AbortSignal.any([req.signal, perReq]) : perReq,
          });
        },
      });
      const res = await cas.login({
        account: input.account,
        password: input.password,
        serviceUrl: this.opts.casServiceUrl,
        signal: abort.signal,
        timeoutMs: this.opts.providerTotalTimeoutMs,
        validate: true,
      });
      try {
        const casUser = res.validation.user;
        if (casUser !== input.account.trim().toLowerCase()) {
          throw new IdentityCoreError(
            "verification_failed",
            "campus identity does not match requested account",
          );
        }
        return {
          schoolUid: casUser,
          studentStatus: "active",
          school: this.opts.schoolCode,
          identityHash: `cqut:${casUser}`,
        };
      } finally {
        res.dispose();
      }
    } catch (error) {
      if (
        error instanceof RetryableProviderError ||
        error instanceof IdentityCoreError
      )
        throw error;
      if (timedOut)
        throw new RetryableProviderError(
          "campus verification exceeded total timeout",
        );
      if (error instanceof CasError) {
        if (error.kind === "AUTH_FAILED")
          throw new IdentityCoreError(
            "verification_failed",
            "campus credentials rejected",
          );
        if (RETRYABLE_MSGS[error.kind])
          throw new RetryableProviderError(RETRYABLE_MSGS[error.kind]!);
      }
      throw new IdentityCoreError(
        "verification_failed",
        error instanceof Error ? error.message : "unknown upstream failure",
      );
    } finally {
      clearTimeout(timer);
    }
  }
}
