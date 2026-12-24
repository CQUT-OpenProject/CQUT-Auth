export type EmailProviderKind = "resend" | "smtp" | "disabled";

export type ResendEmailSettings = {
  apiKey?: string | undefined;
  from?: string | undefined;
};

export type SmtpEmailSettings = {
  host?: string | undefined;
  port?: number | undefined;
  secure?: boolean | undefined;
  user?: string | undefined;
  password?: string | undefined;
  from?: string | undefined;
};

export type EmailSettings = {
  provider: EmailProviderKind;
  resend: ResendEmailSettings;
  smtp: SmtpEmailSettings;
  lastVerifiedAt?: string | undefined;
};

export type EmailSettingsView = {
  provider: EmailProviderKind;
  resend: { from: string; apiKeyConfigured: boolean };
  smtp: {
    host: string;
    port: number | null;
    secure: boolean;
    user: string;
    from: string;
    passwordConfigured: boolean;
  };
  version: number;
  source: "database" | "default";
  verification: {
    status: "verified" | "unverified" | "not_applicable";
    verifiedAt: string | null;
  };
  updatedAt: string | null;
};

export function emptyEmailSettings(): EmailSettings {
  return { provider: "disabled", resend: {}, smtp: {} };
}
