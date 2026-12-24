import { randomId } from "../../utils.js";
import { IdentityCoreError } from "../errors.js";
import {
  hasSafeCredentialLengths,
  type AuthenticatedPrincipal,
  type CampusVerifierProvider,
  type IdentityStore,
  type InteractiveLoginInput,
  type SubjectIdentityRecord,
  type SubjectProfileRecord,
  type VerificationIdentity,
} from "../types.js";

export class InteractiveAuthenticatorService {
  constructor(
    private readonly providers: Map<string, CampusVerifierProvider>,
    private readonly store: IdentityStore,
    private readonly createSubjectId: () => string = () => randomId("subj"),
  ) {}

  async authenticate(
    input: InteractiveLoginInput,
  ): Promise<AuthenticatedPrincipal> {
    if (!input.account || !input.password)
      throw new IdentityCoreError(
        "invalid_request",
        "missing account or password",
      );
    if (!hasSafeCredentialLengths(input.account, input.password)) {
      throw new IdentityCoreError(
        "invalid_request",
        "invalid credential length",
      );
    }
    const provider = this.providers.get(input.provider);
    if (!provider)
      throw new IdentityCoreError(
        "unknown_provider",
        `unknown auth provider: ${input.provider}`,
      );
    const identity = await provider.verifyCredentials({
      account: input.account,
      password: input.password,
    });
    const linked = await this.linkVerifiedIdentity(input.provider, identity);
    const profile = await this.updateProfile(linked.subjectId, (existing) => ({
      preferredUsername: existing?.preferredUsername ?? linked.schoolUid,
      displayName: existing?.displayName ?? `User-${linked.schoolUid}`,
    }));
    const subject = await this.store.findSubject(linked.subjectId);
    if (!subject || subject.status !== "active")
      throw new IdentityCoreError("verification_failed", "subject is inactive");
    return {
      subjectId: linked.subjectId,
      schoolUid: linked.schoolUid,
      school: linked.school,
      studentStatus: linked.currentStudentStatus,
      identitySource: linked.provider,
      identityKey: linked.identityKey,
      emailVerified: profile.emailVerified,
      preferredUsername: profile.preferredUsername ?? linked.schoolUid,
      ...(profile.email ? { email: profile.email } : {}),
      ...(profile.displayName ? { displayName: profile.displayName } : {}),
    };
  }

  setEmail(subjectId: string, email: string) {
    return this.updateProfile(subjectId, () => ({
      email,
      emailVerified: false,
    }));
  }

  setVerifiedEmail(subjectId: string, email: string) {
    return this.updateProfile(subjectId, () => ({
      email,
      emailVerified: true,
    }));
  }

  private async linkVerifiedIdentity(
    provider: string,
    identity: VerificationIdentity,
  ): Promise<SubjectIdentityRecord> {
    const identityKey =
      identity.identityHash ?? `${provider}:${identity.schoolUid}`;
    const now = new Date().toISOString();
    const shared = {
      schoolUid: identity.schoolUid,
      currentStudentStatus: identity.studentStatus,
      school: identity.school,
      updatedAt: now,
    };
    if (await this.store.findIdentity(provider, identityKey)) {
      return this.store.updateIdentity(provider, identityKey, shared);
    }
    const subjectId = this.createSubjectId();
    return this.store.createSubjectWithIdentity(
      { subjectId, status: "active", createdAt: now, updatedAt: now },
      { subjectId, provider, identityKey, createdAt: now, ...shared },
    );
  }

  private async updateProfile(
    subjectId: string,
    merge: (
      existing: SubjectProfileRecord | null,
    ) => Partial<SubjectProfileRecord>,
  ): Promise<SubjectProfileRecord> {
    const existing = await this.store.getProfile(subjectId);
    return this.store.upsertProfile({
      subjectId,
      emailVerified: existing?.emailVerified ?? false,
      ...existing,
      ...merge(existing),
      updatedAt: new Date().toISOString(),
    });
  }
}
