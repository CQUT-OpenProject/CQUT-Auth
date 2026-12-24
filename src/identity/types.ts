import type { StudentStatus } from "../shared/oidc-contracts.js";

export const MAX_LOGIN_ACCOUNT_LENGTH = 128;
export const MAX_LOGIN_PASSWORD_LENGTH = 256;

export function hasSafeCredentialLengths(account: string, password: string) {
  return (
    account.length <= MAX_LOGIN_ACCOUNT_LENGTH &&
    password.length <= MAX_LOGIN_PASSWORD_LENGTH
  );
}

export type VerificationIdentity = {
  schoolUid: string;
  studentStatus: StudentStatus;
  school: string;
  identityHash?: string | undefined;
};

export type VerifyCredentialsInput = { account: string; password: string };

export interface CampusVerifierProvider {
  readonly name: string;
  verifyCredentials(
    input: VerifyCredentialsInput,
  ): Promise<VerificationIdentity>;
}

export type InteractiveLoginInput = {
  provider: string;
  account: string;
  password: string;
};

export type AuthenticatedPrincipal = {
  subjectId: string;
  schoolUid: string;
  school: string;
  studentStatus: StudentStatus;
  identitySource: string;
  identityKey: string;
  email?: string | undefined;
  emailVerified: boolean;
  displayName?: string | undefined;
  preferredUsername: string;
};

export type SubjectRecord = {
  subjectId: string;
  status: "active" | "disabled";
  createdAt: string;
  updatedAt: string;
};

export type SubjectIdentityRecord = {
  subjectId: string;
  provider: string;
  schoolUid: string;
  identityKey: string;
  currentStudentStatus: StudentStatus;
  school: string;
  createdAt: string;
  updatedAt: string;
};

export type SubjectProfileRecord = {
  subjectId: string;
  preferredUsername?: string | undefined;
  displayName?: string | undefined;
  email?: string | undefined;
  emailVerified: boolean;
  updatedAt: string;
};

export interface IdentityStore {
  findSubject(subjectId: string): Promise<SubjectRecord | null>;
  findIdentity(
    provider: string,
    identityKey: string,
  ): Promise<SubjectIdentityRecord | null>;
  createSubjectWithIdentity(
    subject: SubjectRecord,
    identity: SubjectIdentityRecord,
  ): Promise<SubjectIdentityRecord>;
  updateIdentity(
    provider: string,
    identityKey: string,
    patch: Pick<
      SubjectIdentityRecord,
      "schoolUid" | "currentStudentStatus" | "school" | "updatedAt"
    >,
  ): Promise<SubjectIdentityRecord>;
  getProfile(subjectId: string): Promise<SubjectProfileRecord | null>;
  upsertProfile(profile: SubjectProfileRecord): Promise<SubjectProfileRecord>;
}
