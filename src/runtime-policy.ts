import { randomUUID } from "node:crypto";
import {
  DEFAULT_POLICY_VALUES,
  type PolicyValues,
  type StaticConfig,
} from "./config.js";
import { decryptJson, encryptJson } from "./crypto.js";
import type { EmailSender } from "./email/email-sender.js";
import { buildEmailSender } from "./email/runtime-email-sender.js";
import {
  emptyEmailSettings,
  type EmailSettings,
  type EmailSettingsView,
} from "./email/email-settings.js";
import { ClientManagementError } from "./management/management-error.js";
import { requireObject } from "./management/request-body.js";
import type {
  AppSettingAuditAction,
  AppSettingsRepository,
} from "./persistence/contracts.js";
import {
  isValidEmail,
  isValidEmailFromAddress,
  normalizeEmailFromAddress,
} from "./utils.js";

export type { PolicyValues };
export const RUNTIME_POLICY_KEY = "runtime-policy";
export const POLICY_KEYS = Object.keys(
  DEFAULT_POLICY_VALUES,
) as (keyof PolicyValues)[];

const NON_NEGATIVE_KEYS = new Set<keyof PolicyValues>([
  "clientSecretDefaultGraceSeconds",
  "clientSecretRotateMinimumIntervalSeconds",
]);
const BLOCKED_SMTP_HOSTS = new Set([
  "169.254.169.254",
  "0.0.0.0",
  "255.255.255.255",
  "metadata.google.internal",
  "instance-data",
  "::",
  "[::]",
  "fd00:ec2::254",
  "[fd00:ec2::254]",
]);

export type RuntimePolicy = { policy: PolicyValues; email: EmailSettings };
export type RuntimePolicySnapshot = Readonly<{
  policy: Readonly<PolicyValues>;
  email: Readonly<EmailSettings>;
  version: number;
}>;
export type RuntimePolicyView = {
  policy: PolicyValues;
  email: EmailSettingsView;
  version: number;
  loadedVersion: number;
  restartRequired: boolean;
  updatedAt: string | null;
};

type Store = Pick<
  AppSettingsRepository,
  "getAppSetting" | "saveAppSetting" | "listAppSettingAuditLogs"
>;
type Actor = { subjectId: string; sourceIp?: string };

export class RuntimePolicyModule {
  private active!: RuntimePolicy;
  private loadedVersion = 0;

  constructor(
    private readonly store: Store,
    private readonly encryptionSecret: string,
    private readonly defaults: RuntimePolicy,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async initialize(): Promise<RuntimePolicySnapshot> {
    const stored = await this.loadStored();
    this.active = stored?.settings ?? structuredClone(this.defaults);
    validatePolicy(this.active.policy);
    validateEmail(this.active.email);
    this.loadedVersion = stored?.version ?? 0;
    return this.activeSnapshot();
  }

  activeSnapshot(): RuntimePolicySnapshot {
    return Object.freeze({
      policy: Object.freeze({ ...this.active.policy }),
      email: Object.freeze(structuredClone(this.active.email)),
      version: this.loadedVersion,
    });
  }

  async loadEffective(): Promise<EmailSettings> {
    return this.active.email;
  }

  isEmailConfigured(): boolean {
    return this.active.email.provider !== "disabled";
  }

  async getView(): Promise<RuntimePolicyView> {
    const stored = await this.loadStored();
    return this.toView(
      stored?.settings ?? this.defaults,
      stored?.version ?? 0,
      stored?.updatedAt ?? null,
    );
  }

  async update(raw: unknown, actor: Actor): Promise<RuntimePolicyView> {
    const { input, current, expectedVersion } = await this.loadForWrite(raw);
    const policy = parsePolicy(input["policy"]);
    const { email, secretsReplaced } = mergeEmail(
      current.email,
      input["email"],
    );
    validatePolicy(policy);
    validateEmail(email);
    const next = { policy, email };
    const record = await this.save(
      current,
      next,
      expectedVersion,
      this.now().toISOString(),
      actor,
      "runtime_policy.updated",
      (["policy", "email"] as const).filter(
        (k) => JSON.stringify(current[k]) !== JSON.stringify(next[k]),
      ),
      secretsReplaced,
    );
    return this.toView(next, record.version, record.updatedAt);
  }

  async sendTest(
    raw: unknown,
    actor: Actor,
    _sender?: EmailSender,
  ): Promise<RuntimePolicyView> {
    const { input, stored, current, expectedVersion } =
      await this.loadForWrite(raw);
    const email =
      input["email"] === undefined
        ? current.email
        : mergeEmail(current.email, input["email"]).email;
    validateEmail(email);
    if (email.provider === "disabled")
      invalid("email provider must be enabled", "email.provider");
    const recipient =
      typeof input["recipient"] === "string"
        ? input["recipient"].trim().toLowerCase()
        : "";
    if (!isValidEmail(recipient))
      invalid("recipient must be a valid email address", "recipient");
    await (_sender ?? buildEmailSender(email)).sendVerificationCode({
      to: recipient,
      code: "000000",
      interactionUid: `runtime-policy-test-${randomUUID()}`,
      expiresInSeconds: current.policy.emailVerifyCodeTtlSeconds,
    });
    if (!sameEmailConfig(email, current.email)) {
      return this.toView(
        current,
        stored?.version ?? 0,
        stored?.updatedAt ?? null,
      );
    }
    const verifiedAt = this.now().toISOString();
    const next = {
      ...current,
      email: { ...current.email, lastVerifiedAt: verifiedAt },
    };
    const record = await this.save(
      current,
      next,
      expectedVersion,
      verifiedAt,
      actor,
      "runtime_policy.verified",
      ["email.verification"],
      { resendApiKey: false, smtpPassword: false },
    );
    return this.toView(next, record.version, record.updatedAt);
  }

  listAuditLogs(limit = 50) {
    return this.store.listAppSettingAuditLogs(RUNTIME_POLICY_KEY, limit);
  }

  private async loadForWrite(raw: unknown) {
    const input = requireObject(raw, "request body");
    const stored = await this.loadStored();
    const expectedVersion = nonNegativeInteger(
      input["expectedVersion"],
      "expectedVersion",
    );
    if (expectedVersion !== (stored?.version ?? 0)) conflict();
    return {
      input,
      stored,
      current: stored?.settings ?? this.defaults,
      expectedVersion,
    };
  }

  private async loadStored() {
    const record = await this.store.getAppSetting(RUNTIME_POLICY_KEY);
    if (!record) return null;
    const settings = await decryptJson<RuntimePolicy>(
      this.encryptionSecret,
      record.valueCiphertext,
    );
    validatePolicy(settings.policy);
    validateEmail(settings.email);
    return { settings, version: record.version, updatedAt: record.updatedAt };
  }

  private async save(
    previous: RuntimePolicy,
    next: RuntimePolicy,
    expectedVersion: number,
    updatedAt: string,
    actor: Actor,
    action: AppSettingAuditAction,
    changedFields: string[],
    secretsReplaced: Record<string, boolean>,
  ) {
    const result = await this.store.saveAppSetting({
      key: RUNTIME_POLICY_KEY,
      valueCiphertext: await encryptJson(this.encryptionSecret, next),
      expectedVersion,
      updatedAt,
      audit: {
        actorSubjectId: actor.subjectId,
        action,
        changedFields,
        previousValues: auditValues(previous),
        newValues: auditValues(next),
        secretsReplaced,
        ...(actor.sourceIp ? { sourceIp: actor.sourceIp } : {}),
        createdAt: updatedAt,
      },
    });
    if (result.status === "version_conflict") conflict();
    return result.record;
  }

  private toView(
    settings: RuntimePolicy,
    version: number,
    updatedAt: string | null,
  ): RuntimePolicyView {
    return {
      policy: settings.policy,
      email: emailView(settings.email, version, updatedAt),
      version,
      loadedVersion: this.loadedVersion,
      restartRequired: version !== this.loadedVersion,
      updatedAt,
    };
  }
}

export function defaultRuntimePolicy(config: StaticConfig): RuntimePolicy {
  return {
    policy: Object.fromEntries(
      POLICY_KEYS.map((k) => [k, config[k]]),
    ) as PolicyValues,
    email: emptyEmailSettings(),
  };
}

function parsePolicy(value: unknown): PolicyValues {
  const input = requireObject(value, "policy");
  const out: Record<string, number | boolean> = {};
  for (const k of POLICY_KEYS) {
    out[k] = k.endsWith("AdminExempt")
      ? booleanValue(input[k], k)
      : nonNegativeInteger(input[k], k);
  }
  return out as PolicyValues;
}

function validatePolicy(p: PolicyValues) {
  for (const k of POLICY_KEYS) {
    const v = p[k];
    const allowZero = NON_NEGATIVE_KEYS.has(k);
    if (typeof v === "number" && (allowZero ? v < 0 : v <= 0)) {
      invalid(
        `${k} must be a ${allowZero ? "non-negative" : "positive"} integer`,
        k,
      );
    }
  }
  const rules: Array<[boolean, string, string]> = [
    [
      p.sessionIdleTtlSeconds > p.sessionTtlSeconds,
      "session idle TTL must not exceed session TTL",
      "sessionIdleTtlSeconds",
    ],
    [
      p.csrfTokenTtlSeconds > p.interactionTtlSeconds,
      "CSRF token TTL must not exceed interaction TTL",
      "csrfTokenTtlSeconds",
    ],
    [
      p.grantTtlSeconds < p.refreshTokenTtlSeconds,
      "grant TTL must not be shorter than refresh token TTL",
      "grantTtlSeconds",
    ],
    [
      p.clientSecretDefaultGraceSeconds > p.clientSecretMaxGraceSeconds,
      "default secret grace must not exceed maximum",
      "clientSecretDefaultGraceSeconds",
    ],
  ];
  for (const [failed, msg, field] of rules) if (failed) invalid(msg, field);
}

function mergeEmail(current: EmailSettings, raw: unknown) {
  const input = requireObject(raw, "email");
  const provider = input["provider"];
  if (provider !== "resend" && provider !== "smtp" && provider !== "disabled") {
    invalid("invalid email provider", "email.provider");
  }
  const resend = requireObject(input["resend"] ?? {}, "email.resend");
  const smtp = requireObject(input["smtp"] ?? {}, "email.smtp");
  const resendApiKey = nonEmptyString(resend["apiKey"]);
  const smtpPassword = nonEmptyString(smtp["password"]);
  const next: EmailSettings = {
    provider,
    resend: {
      apiKey: resendApiKey ?? current.resend.apiKey,
      from: fromAddress(
        resend["from"],
        current.resend.from,
        "email.resend.from",
      ),
    },
    smtp: {
      host: optionalText(smtp["host"], current.smtp.host),
      port:
        smtp["port"] === null || smtp["port"] === ""
          ? undefined
          : smtp["port"] === undefined
            ? current.smtp.port
            : nonNegativeInteger(smtp["port"], "email.smtp.port"),
      secure:
        smtp["secure"] === undefined
          ? current.smtp.secure
          : booleanValue(smtp["secure"], "email.smtp.secure"),
      user: optionalText(smtp["user"], current.smtp.user),
      password: smtpPassword ?? current.smtp.password,
      from: fromAddress(smtp["from"], current.smtp.from, "email.smtp.from"),
    },
  };
  return {
    email:
      sameEmailConfig(current, next) && current.lastVerifiedAt
        ? { ...next, lastVerifiedAt: current.lastVerifiedAt }
        : next,
    secretsReplaced: {
      resendApiKey: Boolean(resendApiKey),
      smtpPassword: Boolean(smtpPassword),
    },
  };
}

const sameEmailConfig = (a: EmailSettings, b: EmailSettings) =>
  JSON.stringify({ ...a, lastVerifiedAt: undefined }) ===
  JSON.stringify({ ...b, lastVerifiedAt: undefined });

function validateEmail(e: EmailSettings) {
  if (e.provider === "resend" && (!e.resend.apiKey || !e.resend.from)) {
    invalid("Resend API key and sender are required", "email.resend");
  }
  if (e.provider === "smtp" && (!e.smtp.host || !e.smtp.port || !e.smtp.from)) {
    invalid("SMTP host, port and sender are required", "email.smtp");
  }
  if (e.smtp.port && e.smtp.port > 65535)
    invalid("SMTP port must not exceed 65535", "email.smtp.port");
  const host = e.smtp.host?.trim().toLowerCase();
  if (host && (BLOCKED_SMTP_HOSTS.has(host) || /:\/\/|[/\\@?#\s]/.test(host))) {
    invalid("SMTP host is invalid or not permitted", "email.smtp.host");
  }
}

function emailView(
  s: EmailSettings,
  version: number,
  updatedAt: string | null,
): EmailSettingsView {
  return {
    provider: s.provider,
    resend: {
      from: s.resend.from ?? "",
      apiKeyConfigured: Boolean(s.resend.apiKey),
    },
    smtp: {
      host: s.smtp.host ?? "",
      port: s.smtp.port ?? null,
      secure: s.smtp.secure ?? false,
      user: s.smtp.user ?? "",
      from: s.smtp.from ?? "",
      passwordConfigured: Boolean(s.smtp.password),
    },
    version,
    source: version ? "database" : "default",
    verification: {
      status:
        s.provider === "disabled"
          ? "not_applicable"
          : s.lastVerifiedAt
            ? "verified"
            : "unverified",
      verifiedAt: s.lastVerifiedAt ?? null,
    },
    updatedAt,
  };
}

function nonNegativeInteger(value: unknown, field: string) {
  if (!Number.isInteger(value) || Number(value) < 0)
    invalid(`${field} must be a non-negative integer`, field);
  return Number(value);
}

function booleanValue(value: unknown, field: string) {
  if (typeof value !== "boolean") invalid(`${field} must be a boolean`, field);
  return value;
}

const nonEmptyString = (value: unknown) =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

function optionalText(value: unknown, current?: string) {
  if (value === undefined) return current;
  if (value === null) return undefined;
  if (typeof value !== "string") invalid("value must be a string");
  return value.trim() || undefined;
}

// Write-path only: stored legacy values are left untouched on read so a bad
// historical sender never blocks startup, but every save repairs/rejects it.
function fromAddress(
  value: unknown,
  current: string | undefined,
  field: string,
) {
  const text = optionalText(value, current);
  if (text === undefined) return undefined;
  const normalized = normalizeEmailFromAddress(text);
  if (!isValidEmailFromAddress(normalized)) {
    invalid(
      "sender must be 'email@example.com' or 'Name <email@example.com>'",
      field,
    );
  }
  return normalized;
}

function auditValues({ policy, email }: RuntimePolicy) {
  const { host, port, secure, user, from } = email.smtp;
  return {
    policy,
    email: {
      provider: email.provider,
      resend: { from: email.resend.from },
      smtp: { host, port, secure, user, from },
      verifiedAt: email.lastVerifiedAt ?? null,
    },
  };
}

function conflict(): never {
  throw new ClientManagementError(
    409,
    "version_conflict",
    "runtime policy changed concurrently; reload and retry",
  );
}

function invalid(message: string, field?: string): never {
  throw new ClientManagementError(400, "invalid_request", message, field);
}
