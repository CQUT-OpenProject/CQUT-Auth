import { IdentityCoreError, RetryableProviderError } from "../errors.js";
import type {
  CampusVerifierProvider,
  VerificationIdentity,
  VerifyCredentialsInput,
} from "../types.js";

export const MOCK_SIMULATE_UPSTREAM_OUTAGE_PASSWORD =
  "__simulate_upstream_outage__";

export class MockCampusVerifierProvider implements CampusVerifierProvider {
  readonly name = "mock";

  constructor(private readonly options: { schoolCode: string }) {}

  async verifyCredentials(
    input: VerifyCredentialsInput,
  ): Promise<VerificationIdentity> {
    if (input.password === MOCK_SIMULATE_UPSTREAM_OUTAGE_PASSWORD) {
      throw new RetryableProviderError("mock upstream outage");
    }
    if (input.password.trim().length === 0) {
      throw new IdentityCoreError("verification_failed", "verification failed");
    }
    const schoolUid = input.account || "mock-student-001";
    return {
      schoolUid,
      studentStatus: "active",
      school: this.options.schoolCode,
      identityHash: `mock:${schoolUid}`,
    };
  }
}
